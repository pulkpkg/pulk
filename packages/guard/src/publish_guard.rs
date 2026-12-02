use std::{
    collections::HashSet,
    fmt, fs,
    path::{Path, PathBuf},
};

use serde_json::Value;

use crate::workspace_exclude::PackageManagerKind;

const DEPENDENCY_SECTIONS: &[&str] = &["dependencies", "optionalDependencies", "peerDependencies"];

const NPM_BLOCKED_PROTOCOLS: &[&str] = &[
    "workspace:",
    "catalog:",
    "link:",
    "file:",
    "portal:",
    "patch:",
];

const PNPM_BLOCKED_PROTOCOLS: &[&str] = &["link:", "file:", "portal:", "patch:"];

const SKIP_WALK_DIRS: &[&str] = &["node_modules", ".git", "target", ".pulk"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PublishProtocolViolation {
    pub section: String,
    pub dependency: String,
    pub specifier: String,
    pub protocol: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PublishGuardError {
    pub manager: PackageManagerKind,
    pub manifest_path: PathBuf,
    pub package_name: Option<String>,
    pub violations: Vec<PublishProtocolViolation>,
}

impl fmt::Display for PublishGuardError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let manager_name = match self.manager {
            PackageManagerKind::Npm => "npm",
            PackageManagerKind::Pnpm => "pnpm",
            PackageManagerKind::Other => "package manager",
        };
        let pkg_label = match &self.package_name {
            Some(name) => format!(" for {name} ({})", self.manifest_path.display()),
            None => format!(" ({})", self.manifest_path.display()),
        };
        writeln!(
            f,
            "Pulk Guard blocked `{manager_name} publish`{pkg_label}: unpublishable dependency protocol(s) found:"
        )?;
        for violation in &self.violations {
            writeln!(
                f,
                "  - {}.{}: {:?} (protocol {:?} cannot be published with `{manager_name} publish`)",
                violation.section, violation.dependency, violation.specifier, violation.protocol
            )?;
        }
        let has_workspace_or_catalog = self
            .violations
            .iter()
            .any(|v| v.protocol == "workspace:" || v.protocol == "catalog:");
        if self.manager == PackageManagerKind::Npm && has_workspace_or_catalog {
            write!(
                f,
                "Hint: use `pnpm publish` (which rewrites `workspace:` and `catalog:` protocols) or replace them with semver ranges before publishing."
            )
        } else {
            write!(
                f,
                "Hint: replace local or patch dependency protocols with publishable semver ranges before publishing."
            )
        }
    }
}

impl std::error::Error for PublishGuardError {}

#[derive(Debug, Clone, PartialEq, Eq)]
enum PublishTarget {
    NotPublish,
    SkipTarball,
    Directories(Vec<PathBuf>),
}

#[derive(Debug, Clone)]
struct WorkspacePackage {
    dir: PathBuf,
    name: Option<String>,
    private: bool,
}

fn ends_with_ignore_ascii_case(haystack: &[u8], suffix: &[u8]) -> bool {
    haystack.len() >= suffix.len()
        && haystack[haystack.len() - suffix.len()..].eq_ignore_ascii_case(suffix)
}

fn is_tarball_arg(arg: &str) -> bool {
    let bytes = arg.as_bytes();
    ends_with_ignore_ascii_case(bytes, b".tgz") || ends_with_ignore_ascii_case(bytes, b".tar.gz")
}

fn resolve_path(base: &Path, raw: &str) -> PathBuf {
    let path = Path::new(raw);
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        base.join(path)
    }
}

fn flag_takes_value(manager: PackageManagerKind, flag: &str) -> bool {
    if flag.contains('=') {
        return false;
    }
    match manager {
        PackageManagerKind::Npm => matches!(
            flag,
            "-C" | "--prefix"
                | "-w"
                | "--workspace"
                | "--tag"
                | "--access"
                | "--otp"
                | "--registry"
                | "--provenance-file"
                | "--loglevel"
                | "--userconfig"
                | "--globalconfig"
                | "--cache"
                | "--ca"
                | "--cafile"
                | "--cert"
                | "--key"
                | "--proxy"
                | "--https-proxy"
                | "--noproxy"
                | "--scope"
                | "--auth-type"
                | "--before"
                | "--cpu"
                | "--os"
                | "--libc"
                | "--fetch-retries"
                | "--fetch-retry-factor"
                | "--fetch-retry-mintimeout"
                | "--fetch-retry-maxtimeout"
                | "--fetch-timeout"
                | "--maxsockets"
                | "--script-shell"
                | "--shell"
                | "--tag-version-prefix"
                | "--tmp"
                | "--umask"
                | "--viewer"
                | "--which"
                | "--cidr"
        ),
        PackageManagerKind::Pnpm => matches!(
            flag,
            "-C" | "--dir"
                | "-F"
                | "--filter"
                | "--filter-prod"
                | "--changed-files-ignore-pattern"
                | "--test-pattern"
                | "--workspace-concurrency"
                | "--tag"
                | "--access"
                | "--otp"
                | "--registry"
                | "--publish-branch"
                | "--config"
                | "--loglevel"
                | "--reporter"
                | "--store-dir"
                | "--virtual-store-dir"
                | "--modules-dir"
                | "--cache-dir"
                | "--state-dir"
                | "--config-dir"
        ),
        PackageManagerKind::Other => false,
    }
}

fn strip_dir_flag(manager: PackageManagerKind, arg: &str) -> Option<&str> {
    arg.strip_prefix("-C=").or_else(|| match manager {
        PackageManagerKind::Npm => arg.strip_prefix("--prefix="),
        PackageManagerKind::Pnpm => arg.strip_prefix("--dir="),
        PackageManagerKind::Other => None,
    })
}

fn strip_workspace_flag(arg: &str) -> Option<&str> {
    arg.strip_prefix("--workspace=")
        .or_else(|| arg.strip_prefix("-w="))
}

fn strip_filter_flag(arg: &str) -> Option<&str> {
    arg.strip_prefix("--filter=")
        .or_else(|| arg.strip_prefix("--filter-prod="))
        .or_else(|| arg.strip_prefix("-F="))
}

fn wildcard_match_bytes(p: &[u8], t: &[u8]) -> bool {
    let (mut pi, mut ti) = (0, 0);
    let mut star_idx: Option<usize> = None;
    let mut match_idx = 0;

    while ti < t.len() {
        if pi < p.len() && (p[pi] == b'?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == b'*' {
            star_idx = Some(pi);
            match_idx = ti;
            pi += 1;
        } else if let Some(si) = star_idx {
            pi = si + 1;
            match_idx += 1;
            ti = match_idx;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == b'*' {
        pi += 1;
    }
    pi == p.len()
}

fn wildcard_match(pattern: &str, text: &str) -> bool {
    if pattern.is_ascii() && text.is_ascii() {
        return wildcard_match_bytes(pattern.as_bytes(), text.as_bytes());
    }
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0, 0);
    let mut star_idx: Option<usize> = None;
    let mut match_idx = 0;

    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_idx = Some(pi);
            match_idx = ti;
            pi += 1;
        } else if let Some(si) = star_idx {
            pi = si + 1;
            match_idx += 1;
            ti = match_idx;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

fn path_matches_glob(pattern: &str, rel_path: &str) -> bool {
    let pat_segs: Vec<&str> = pattern
        .trim_matches('/')
        .split('/')
        .filter(|s| !s.is_empty() && *s != ".")
        .collect();
    let path_segs: Vec<&str> = rel_path
        .trim_matches('/')
        .split('/')
        .filter(|s| !s.is_empty() && *s != ".")
        .collect();
    match_segments(&pat_segs, &path_segs)
}

fn match_segments(pat: &[&str], path: &[&str]) -> bool {
    if pat.is_empty() {
        return path.is_empty();
    }
    if pat[0] == "**" {
        if match_segments(&pat[1..], path) {
            return true;
        }
        if !path.is_empty() {
            return match_segments(pat, &path[1..]);
        }
        return false;
    }
    if path.is_empty() {
        return false;
    }
    wildcard_match(pat[0], path[0]) && match_segments(&pat[1..], &path[1..])
}

fn collect_dirs_matching_pattern(current: &Path, pat_segs: &[&str], out: &mut Vec<PathBuf>) {
    if pat_segs.is_empty() {
        if current.join("package.json").is_file() {
            out.push(current.to_path_buf());
        }
        return;
    }

    let seg = pat_segs[0];
    let rest = &pat_segs[1..];

    if seg == "**" {
        collect_dirs_matching_pattern(current, rest, out);
        let Ok(entries) = fs::read_dir(current) else {
            return;
        };
        let mut children: Vec<PathBuf> = entries
            .filter_map(Result::ok)
            .map(|e| e.path())
            .filter(|p| p.is_dir())
            .collect();
        children.sort();
        for child in children {
            let Some(name) = child.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if SKIP_WALK_DIRS.contains(&name) {
                continue;
            }
            collect_dirs_matching_pattern(&child, pat_segs, out);
        }
        return;
    }

    if !seg.contains('*') && !seg.contains('?') {
        let next = current.join(seg);
        if next.is_dir() {
            collect_dirs_matching_pattern(&next, rest, out);
        }
        return;
    }

    let Ok(entries) = fs::read_dir(current) else {
        return;
    };
    let mut children: Vec<PathBuf> = entries
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| p.is_dir())
        .collect();
    children.sort();
    for child in children {
        let Some(name) = child.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if SKIP_WALK_DIRS.contains(&name) {
            continue;
        }
        if wildcard_match(seg, name) {
            collect_dirs_matching_pattern(&child, rest, out);
        }
    }
}

fn expand_workspace_patterns(root: &Path, patterns: &[String]) -> Vec<WorkspacePackage> {
    let mut include_patterns = Vec::new();
    let mut exclude_patterns = Vec::new();
    for raw in patterns {
        let trimmed = raw.trim().trim_end_matches('/');
        if trimmed.is_empty() {
            continue;
        }
        if let Some(neg) = trimmed.strip_prefix('!') {
            let neg = neg.trim().trim_start_matches("./");
            if !neg.is_empty() {
                exclude_patterns.push(neg.to_owned());
            }
        } else {
            let pos = trimmed.trim_start_matches("./");
            if !pos.is_empty() {
                include_patterns.push(pos.to_owned());
            }
        }
    }

    let mut dirs = Vec::new();
    for pat in &include_patterns {
        let segs: Vec<&str> = pat
            .split('/')
            .filter(|s| !s.is_empty() && *s != ".")
            .collect();
        collect_dirs_matching_pattern(root, &segs, &mut dirs);
    }

    let mut seen = HashSet::new();
    let mut packages = Vec::new();
    for dir in dirs {
        if !seen.insert(dir.clone()) {
            continue;
        }
        if let Ok(rel) = dir.strip_prefix(root) {
            let rel_str = rel.to_string_lossy().replace('\\', "/");
            if exclude_patterns
                .iter()
                .any(|ex| path_matches_glob(ex, &rel_str))
            {
                continue;
            }
        }
        let manifest_path = dir.join("package.json");
        let (name, private) = fs::read_to_string(&manifest_path)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| {
                let obj = v.as_object()?;
                let name = obj.get("name").and_then(Value::as_str).map(str::to_owned);
                let private = obj.get("private").and_then(Value::as_bool).unwrap_or(false);
                Some((name, private))
            })
            .unwrap_or((None, false));
        packages.push(WorkspacePackage { dir, name, private });
    }
    packages
}

fn read_npm_workspace_patterns(root: &Path) -> Vec<String> {
    let Ok(content) = fs::read_to_string(root.join("package.json")) else {
        return Vec::new();
    };
    let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(&content) else {
        return Vec::new();
    };
    let Some(ws) = obj.get("workspaces") else {
        return Vec::new();
    };
    let arr = ws
        .as_array()
        .or_else(|| ws.as_object().and_then(|o| o.get("packages")?.as_array()));
    let Some(items) = arr else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect()
}

fn parse_pnpm_workspace_yaml(content: &str) -> Vec<String> {
    let mut patterns = Vec::new();
    let mut in_packages = false;
    for raw_line in content.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if !raw_line.starts_with(' ') && !raw_line.starts_with('\t') {
            in_packages = trimmed.starts_with("packages:");
            continue;
        }
        if !in_packages {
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
                patterns.push(unquoted.to_owned());
            }
        }
    }
    patterns
}

fn find_pnpm_workspace_root(start: &Path) -> Option<PathBuf> {
    let mut current = Some(start);
    while let Some(dir) = current {
        if dir.join("pnpm-workspace.yaml").is_file() {
            return Some(dir.to_path_buf());
        }
        current = dir.parent();
    }
    None
}

fn discover_pnpm_workspaces(base_dir: &Path) -> Vec<WorkspacePackage> {
    let Some(ws_root) = find_pnpm_workspace_root(base_dir) else {
        return Vec::new();
    };
    let Ok(content) = fs::read_to_string(ws_root.join("pnpm-workspace.yaml")) else {
        return Vec::new();
    };
    let patterns = parse_pnpm_workspace_yaml(&content);
    expand_workspace_patterns(&ws_root, &patterns)
}

fn discover_npm_workspaces(base_dir: &Path) -> Vec<WorkspacePackage> {
    let patterns = read_npm_workspace_patterns(base_dir);
    if patterns.is_empty() {
        return Vec::new();
    }
    expand_workspace_patterns(base_dir, &patterns)
}

fn clean_pnpm_filter_selector(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.starts_with('!') {
        return None;
    }
    let without_graph = trimmed
        .trim_start_matches("...")
        .trim_start_matches('^')
        .trim_end_matches("...")
        .trim_end_matches('^');
    let without_braces = without_graph
        .strip_prefix('{')
        .and_then(|s| s.strip_suffix('}'))
        .unwrap_or(without_graph)
        .trim();
    if without_braces.is_empty() {
        None
    } else {
        Some(without_braces)
    }
}

fn dedup_paths(paths: Vec<PathBuf>) -> Vec<PathBuf> {
    if paths.len() <= 1 {
        return paths;
    }
    let mut seen = HashSet::with_capacity(paths.len());
    let mut out = Vec::new();
    for path in paths {
        if seen.insert(path.clone()) {
            out.push(path);
        }
    }
    out
}

fn parse_publish_target(manager: PackageManagerKind, args: &[String], cwd: &Path) -> PublishTarget {
    if manager == PackageManagerKind::Other {
        return PublishTarget::NotPublish;
    }

    let mut base_dir = cwd.to_path_buf();
    let mut workspace_args: Vec<String> = Vec::new();
    let mut npm_all_workspaces = false;
    let mut npm_include_workspace_root = false;
    let mut pnpm_recursive = false;
    let mut pnpm_filters: Vec<String> = Vec::new();
    let mut index = 0;
    let mut found_publish = false;

    while index < args.len() {
        let arg = args[index].as_str();
        if arg == "--" || arg == "-h" || arg == "--help" {
            return PublishTarget::NotPublish;
        }
        if arg == "-C"
            || (manager == PackageManagerKind::Npm && arg == "--prefix")
            || (manager == PackageManagerKind::Pnpm && arg == "--dir")
        {
            if let Some(dir) = args.get(index + 1) {
                base_dir = resolve_path(cwd, dir);
                index += 2;
                continue;
            }
            index += 1;
            continue;
        }
        if let Some(dir) = strip_dir_flag(manager, arg) {
            base_dir = resolve_path(cwd, dir);
            index += 1;
            continue;
        }
        if manager == PackageManagerKind::Npm && (arg == "-w" || arg == "--workspace") {
            if let Some(ws) = args.get(index + 1) {
                workspace_args.push(ws.clone());
                index += 2;
                continue;
            }
            index += 1;
            continue;
        }
        if manager == PackageManagerKind::Npm
            && let Some(ws) = strip_workspace_flag(arg)
        {
            workspace_args.push(ws.to_owned());
            index += 1;
            continue;
        }
        if manager == PackageManagerKind::Npm && (arg == "--workspaces" || arg == "-ws") {
            npm_all_workspaces = true;
            index += 1;
            continue;
        }
        if manager == PackageManagerKind::Npm && arg == "--include-workspace-root" {
            npm_include_workspace_root = true;
            index += 1;
            continue;
        }
        if manager == PackageManagerKind::Pnpm && (arg == "-r" || arg == "--recursive") {
            pnpm_recursive = true;
            index += 1;
            continue;
        }
        if manager == PackageManagerKind::Pnpm
            && (arg == "-F" || arg == "--filter" || arg == "--filter-prod")
        {
            if let Some(filter) = args.get(index + 1) {
                pnpm_filters.push(filter.clone());
                index += 2;
                continue;
            }
            index += 1;
            continue;
        }
        if manager == PackageManagerKind::Pnpm
            && let Some(filter) = strip_filter_flag(arg)
        {
            pnpm_filters.push(filter.to_owned());
            index += 1;
            continue;
        }
        if flag_takes_value(manager, arg) {
            index += 2;
            continue;
        }
        if arg.starts_with('-') {
            index += 1;
            continue;
        }
        if arg == "publish" {
            found_publish = true;
            index += 1;
            break;
        }
        if manager == PackageManagerKind::Pnpm && arg == "stage" {
            index += 1;
            continue;
        }
        return PublishTarget::NotPublish;
    }

    if !found_publish {
        return PublishTarget::NotPublish;
    }

    let mut positional_target: Option<String> = None;
    let mut after_double_dash = false;

    while index < args.len() {
        let arg = args[index].as_str();
        if !after_double_dash {
            if arg == "--" {
                after_double_dash = true;
                index += 1;
                continue;
            }
            if arg == "-h" || arg == "--help" {
                return PublishTarget::NotPublish;
            }
            if arg == "-C"
                || (manager == PackageManagerKind::Npm && arg == "--prefix")
                || (manager == PackageManagerKind::Pnpm && arg == "--dir")
            {
                if let Some(dir) = args.get(index + 1) {
                    base_dir = resolve_path(cwd, dir);
                    index += 2;
                    continue;
                }
                index += 1;
                continue;
            }
            if let Some(dir) = strip_dir_flag(manager, arg) {
                base_dir = resolve_path(cwd, dir);
                index += 1;
                continue;
            }
            if manager == PackageManagerKind::Npm && (arg == "-w" || arg == "--workspace") {
                if let Some(ws) = args.get(index + 1) {
                    workspace_args.push(ws.clone());
                    index += 2;
                    continue;
                }
                index += 1;
                continue;
            }
            if manager == PackageManagerKind::Npm
                && let Some(ws) = strip_workspace_flag(arg)
            {
                workspace_args.push(ws.to_owned());
                index += 1;
                continue;
            }
            if manager == PackageManagerKind::Npm && (arg == "--workspaces" || arg == "-ws") {
                npm_all_workspaces = true;
                index += 1;
                continue;
            }
            if manager == PackageManagerKind::Npm && arg == "--include-workspace-root" {
                npm_include_workspace_root = true;
                index += 1;
                continue;
            }
            if manager == PackageManagerKind::Pnpm && (arg == "-r" || arg == "--recursive") {
                pnpm_recursive = true;
                index += 1;
                continue;
            }
            if manager == PackageManagerKind::Pnpm
                && (arg == "-F" || arg == "--filter" || arg == "--filter-prod")
            {
                if let Some(filter) = args.get(index + 1) {
                    pnpm_filters.push(filter.clone());
                    index += 2;
                    continue;
                }
                index += 1;
                continue;
            }
            if manager == PackageManagerKind::Pnpm
                && let Some(filter) = strip_filter_flag(arg)
            {
                pnpm_filters.push(filter.to_owned());
                index += 1;
                continue;
            }
            if flag_takes_value(manager, arg) {
                index += 2;
                continue;
            }
            if arg.starts_with('-') {
                index += 1;
                continue;
            }
        }
        if positional_target.is_none() {
            positional_target = Some(arg.to_owned());
        }
        index += 1;
    }

    if let Some(target) = positional_target {
        if is_tarball_arg(&target) {
            return PublishTarget::SkipTarball;
        }
        let resolved = resolve_path(&base_dir, &target);
        if resolved.is_dir() {
            return PublishTarget::Directories(vec![resolved]);
        }
        // If `target` is neither a tarball nor an existing directory, it may be
        // the value of an unknown `--flag value` pair (or an existing non-tarball
        // file). Fall through to inspect `base_dir` / workspace targets instead of
        // failing open.
    }

    if manager == PackageManagerKind::Npm {
        if !workspace_args.is_empty() {
            let mut dirs = Vec::new();
            let mut unresolved = Vec::new();
            for ws in &workspace_args {
                let candidate = resolve_path(&base_dir, ws);
                if candidate.is_dir() {
                    dirs.push(candidate);
                } else {
                    unresolved.push(ws.as_str());
                }
            }
            if !unresolved.is_empty() {
                let packages = discover_npm_workspaces(&base_dir);
                for ws in unresolved {
                    for pkg in &packages {
                        if pkg.name.as_deref() == Some(ws) {
                            dirs.push(pkg.dir.clone());
                        }
                    }
                }
            }
            if npm_include_workspace_root {
                dirs.push(base_dir.clone());
            }
            let dirs = dedup_paths(dirs);
            if !dirs.is_empty() {
                return PublishTarget::Directories(dirs);
            }
        } else if npm_all_workspaces {
            let mut dirs: Vec<PathBuf> = discover_npm_workspaces(&base_dir)
                .into_iter()
                .filter(|pkg| !pkg.private)
                .map(|pkg| pkg.dir)
                .collect();
            if npm_include_workspace_root {
                dirs.push(base_dir.clone());
            }
            let dirs = dedup_paths(dirs);
            if !dirs.is_empty() {
                return PublishTarget::Directories(dirs);
            }
        }
    }

    if manager == PackageManagerKind::Pnpm {
        if !pnpm_filters.is_empty() {
            let mut dirs = Vec::new();
            let mut workspaces: Option<Vec<WorkspacePackage>> = None;
            for raw in &pnpm_filters {
                let Some(selector) = clean_pnpm_filter_selector(raw) else {
                    continue;
                };
                let candidate = resolve_path(&base_dir, selector);
                if candidate.is_dir() {
                    dirs.push(candidate);
                    continue;
                }
                let pkgs = workspaces.get_or_insert_with(|| discover_pnpm_workspaces(&base_dir));
                let ws_root =
                    find_pnpm_workspace_root(&base_dir).unwrap_or_else(|| base_dir.clone());
                let path_pat = selector.trim_start_matches("./");
                let is_path_glob = selector.contains('/') || selector.starts_with('.');
                for pkg in pkgs.iter() {
                    let name_matches = pkg
                        .name
                        .as_deref()
                        .is_some_and(|name| wildcard_match(selector, name));
                    let path_matches = is_path_glob
                        && pkg.dir.strip_prefix(&ws_root).ok().is_some_and(|rel| {
                            let rel_str = rel.to_string_lossy().replace('\\', "/");
                            path_matches_glob(path_pat, &rel_str)
                        });
                    if name_matches || path_matches {
                        dirs.push(pkg.dir.clone());
                    }
                }
            }
            let dirs = dedup_paths(dirs);
            if !dirs.is_empty() {
                return PublishTarget::Directories(dirs);
            }
        } else if pnpm_recursive {
            let dirs: Vec<PathBuf> = discover_pnpm_workspaces(&base_dir)
                .into_iter()
                .filter(|pkg| !pkg.private)
                .map(|pkg| pkg.dir)
                .collect();
            let dirs = dedup_paths(dirs);
            if !dirs.is_empty() {
                return PublishTarget::Directories(dirs);
            }
        }
    }

    PublishTarget::Directories(vec![base_dir])
}

pub fn blocked_protocol(manager: PackageManagerKind, specifier: &str) -> Option<&'static str> {
    let trimmed = specifier.trim();
    let first = trimmed.as_bytes().first().copied()?.to_ascii_lowercase();
    if !matches!(first, b'w' | b'c' | b'l' | b'f' | b'p') {
        return None;
    }
    let protocols = match manager {
        PackageManagerKind::Npm => NPM_BLOCKED_PROTOCOLS,
        PackageManagerKind::Pnpm => PNPM_BLOCKED_PROTOCOLS,
        PackageManagerKind::Other => return None,
    };
    let bytes = trimmed.as_bytes();
    for &proto in protocols {
        let pb = proto.as_bytes();
        if bytes.len() >= pb.len() && bytes[..pb.len()].eq_ignore_ascii_case(pb) {
            return Some(proto);
        }
    }
    None
}

fn resolve_pnpm_publish_manifest(
    dir: &Path,
    root: &serde_json::Map<String, Value>,
) -> Option<(PathBuf, String)> {
    let subdir = root
        .get("publishConfig")?
        .as_object()?
        .get("directory")?
        .as_str()?
        .trim();
    if subdir.is_empty() {
        return None;
    }
    let publish_manifest = resolve_path(dir, subdir).join("package.json");
    let publish_content = fs::read_to_string(&publish_manifest).ok()?;
    Some((publish_manifest, publish_content))
}

fn inspect_manifest_object(
    manager: PackageManagerKind,
    manifest_path: &Path,
    root: &serde_json::Map<String, Value>,
) -> Result<(), PublishGuardError> {
    let mut violations = Vec::new();
    for &section in DEPENDENCY_SECTIONS {
        let Some(Value::Object(deps)) = root.get(section) else {
            continue;
        };
        for (dep_name, dep_val) in deps {
            let Some(specifier) = dep_val.as_str() else {
                continue;
            };
            if let Some(protocol) = blocked_protocol(manager, specifier) {
                violations.push(PublishProtocolViolation {
                    section: section.to_owned(),
                    dependency: dep_name.clone(),
                    specifier: specifier.to_owned(),
                    protocol: protocol.to_owned(),
                });
            }
        }
    }
    if violations.is_empty() {
        return Ok(());
    }
    let package_name = root.get("name").and_then(Value::as_str).map(str::to_owned);
    violations.sort_by(|a, b| {
        a.section
            .cmp(&b.section)
            .then_with(|| a.dependency.cmp(&b.dependency))
    });
    Err(PublishGuardError {
        manager,
        manifest_path: manifest_path.to_path_buf(),
        package_name,
        violations,
    })
}

pub fn inspect_manifest_str(
    manager: PackageManagerKind,
    manifest_path: &Path,
    content: &str,
) -> Result<(), PublishGuardError> {
    let Ok(Value::Object(root)) = serde_json::from_str::<Value>(content) else {
        return Ok(());
    };
    inspect_manifest_object(manager, manifest_path, &root)
}

pub fn check_publish_command_in_dir(
    command: &str,
    command_args: &[String],
    cwd: &Path,
) -> Result<(), PublishGuardError> {
    if !command_args.iter().any(|arg| arg == "publish") {
        return Ok(());
    }
    let manager = PackageManagerKind::from_command(command);
    let dirs = match parse_publish_target(manager, command_args, cwd) {
        PublishTarget::NotPublish | PublishTarget::SkipTarball => return Ok(()),
        PublishTarget::Directories(dirs) => dirs,
    };
    for dir in dirs {
        let manifest_path = dir.join("package.json");
        let Ok(content) = fs::read_to_string(&manifest_path) else {
            continue;
        };
        let Ok(Value::Object(root)) = serde_json::from_str::<Value>(&content) else {
            continue;
        };
        if manager == PackageManagerKind::Pnpm
            && let Some((publish_manifest, publish_content)) =
                resolve_pnpm_publish_manifest(&dir, &root)
        {
            inspect_manifest_str(manager, &publish_manifest, &publish_content)?;
            continue;
        }
        inspect_manifest_object(manager, &manifest_path, &root)?;
    }
    Ok(())
}

pub fn check_publish_command(
    command: &str,
    command_args: &[String],
) -> Result<(), PublishGuardError> {
    if !command_args.iter().any(|arg| arg == "publish") {
        return Ok(());
    }
    #[allow(clippy::disallowed_methods)] // CLI guard resolves implicit relative paths from initial cwd
    let Ok(cwd) = std::env::current_dir() else {
        return Ok(());
    };
    check_publish_command_in_dir(command, command_args, &cwd)
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};

    use super::*;

    fn temp_dir(prefix: &str) -> PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let id = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "pulk-publish-guard-{prefix}-{}-{id}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn s(items: &[&str]) -> Vec<String> {
        items.iter().map(|item| (*item).to_owned()).collect()
    }

    #[test]
    fn blocks_workspace_protocol_under_npm_publish_regression_8h_wasm() {
        let dir = temp_dir("npm-workspace");
        fs::write(
            dir.join("package.json"),
            r#"{
  "name": "@8h/wasm",
  "version": "0.1.4",
  "dependencies": {
    "@8h/decoder": "workspace:*"
  }
}"#,
        )
        .unwrap();

        let err = check_publish_command_in_dir("npm", &s(&["publish", "--access", "public"]), &dir)
            .unwrap_err();
        assert_eq!(err.manager, PackageManagerKind::Npm);
        assert_eq!(err.package_name.as_deref(), Some("@8h/wasm"));
        assert_eq!(err.violations.len(), 1);
        assert_eq!(err.violations[0].section, "dependencies");
        assert_eq!(err.violations[0].dependency, "@8h/decoder");
        assert_eq!(err.violations[0].specifier, "workspace:*");
        assert_eq!(err.violations[0].protocol, "workspace:");

        let rendered = err.to_string();
        assert!(rendered.contains("Pulk Guard blocked `npm publish`"));
        assert!(rendered.contains("@8h/wasm"));
        assert!(rendered.contains("dependencies.@8h/decoder"));
        assert!(rendered.contains("pnpm publish"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn blocks_all_unpublishable_protocols_across_all_consumer_sections_for_npm() {
        let dir = temp_dir("npm-all-protocols");
        fs::write(
            dir.join("package.json"),
            r#"{
  "name": "@8h/test-pkg",
  "dependencies": {
    "a-ws": "workspace:^",
    "b-cat": "catalog:default",
    "c-link": "link:../c"
  },
  "optionalDependencies": {
    "d-file": "file:../d",
    "e-portal": "portal:../e"
  },
  "peerDependencies": {
    "f-patch": "patch:f@1.0.0#./f.patch"
  },
  "devDependencies": {
    "dev-ws": "workspace:*",
    "dev-link": "link:../dev"
  }
}"#,
        )
        .unwrap();

        let err =
            check_publish_command_in_dir("/usr/local/bin/npm", &s(&["publish"]), &dir).unwrap_err();
        let found: Vec<(&str, &str, &str)> = err
            .violations
            .iter()
            .map(|v| {
                (
                    v.section.as_str(),
                    v.dependency.as_str(),
                    v.protocol.as_str(),
                )
            })
            .collect();
        assert_eq!(
            found,
            vec![
                ("dependencies", "a-ws", "workspace:"),
                ("dependencies", "b-cat", "catalog:"),
                ("dependencies", "c-link", "link:"),
                ("optionalDependencies", "d-file", "file:"),
                ("optionalDependencies", "e-portal", "portal:"),
                ("peerDependencies", "f-patch", "patch:"),
            ]
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn pnpm_publish_allows_workspace_and_catalog_but_blocks_local_and_patch() {
        let dir = temp_dir("pnpm-protocols");
        fs::write(
            dir.join("package.json"),
            r#"{
  "name": "@8h/wasm",
  "dependencies": {
    "@8h/decoder": "workspace:*",
    "semver": "catalog:default"
  },
  "optionalDependencies": {
    "@8h/opt": "workspace:^"
  },
  "peerDependencies": {
    "@8h/peer": "catalog:"
  }
}"#,
        )
        .unwrap();

        assert!(
            check_publish_command_in_dir("pnpm", &s(&["publish", "--no-git-checks"]), &dir).is_ok()
        );

        fs::write(
            dir.join("package.json"),
            r#"{
  "name": "@8h/wasm",
  "dependencies": {
    "@8h/decoder": "workspace:*",
    "local-link": "link:../local",
    "local-file": "file:../file"
  },
  "optionalDependencies": {
    "local-portal": "portal:../portal"
  },
  "peerDependencies": {
    "patched": "patch:foo@1.0.0#./foo.patch"
  }
}"#,
        )
        .unwrap();

        let err = check_publish_command_in_dir("pnpm.cmd", &s(&["publish"]), &dir).unwrap_err();
        let found: Vec<(&str, &str)> = err
            .violations
            .iter()
            .map(|v| (v.dependency.as_str(), v.protocol.as_str()))
            .collect();
        assert_eq!(
            found,
            vec![
                ("local-file", "file:"),
                ("local-link", "link:"),
                ("local-portal", "portal:"),
                ("patched", "patch:"),
            ]
        );
        let rendered = err.to_string();
        assert!(rendered.contains("Pulk Guard blocked `pnpm publish`"));
        assert!(!rendered.contains("use `pnpm publish`"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn allows_dev_dependencies_and_valid_specifiers() {
        let dir = temp_dir("valid-specs");
        fs::write(
            dir.join("package.json"),
            r#"{
  "name": "@8h/clean",
  "dependencies": {
    "semver": "^7.6.0",
    "aliased": "npm:real-pkg@^1.0.0",
    "exact": "1.2.3",
    "range": ">=1.0.0 <2.0.0",
    "star": "*"
  },
  "devDependencies": {
    "@8h/internal": "workspace:*",
    "local-tool": "link:../tool",
    "cat-dep": "catalog:"
  }
}"#,
        )
        .unwrap();

        assert!(check_publish_command_in_dir("npm", &s(&["publish"]), &dir).is_ok());
        assert!(check_publish_command_in_dir("pnpm", &s(&["publish"]), &dir).is_ok());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn skips_tarball_arguments_and_non_publish_commands() {
        let dir = temp_dir("tarball-and-non-publish");
        fs::write(
            dir.join("package.json"),
            r#"{
  "name": "@8h/wasm",
  "dependencies": { "@8h/decoder": "workspace:*" }
}"#,
        )
        .unwrap();
        let tarball = dir.join("8h-wasm-0.1.4.tgz");
        fs::write(&tarball, b"fake-tarball").unwrap();

        assert!(
            check_publish_command_in_dir("npm", &s(&["publish", "./8h-wasm-0.1.4.tgz"]), &dir)
                .is_ok()
        );
        assert!(
            check_publish_command_in_dir(
                "npm",
                &s(&["publish", "--access", "public", "pkg.tar.gz"]),
                &dir
            )
            .is_ok()
        );
        assert!(check_publish_command_in_dir("npm", &s(&["publish", "PKG.TGZ"]), &dir).is_ok());
        assert!(
            check_publish_command_in_dir("pnpm", &s(&["publish", "./8h-wasm-0.1.4.tgz"]), &dir)
                .is_ok()
        );

        // Non-publish commands and help flags must not be blocked.
        assert!(check_publish_command_in_dir("npm", &s(&["install"]), &dir).is_ok());
        assert!(check_publish_command_in_dir("npm", &s(&["run", "publish"]), &dir).is_ok());
        assert!(check_publish_command_in_dir("npm", &s(&["help", "publish"]), &dir).is_ok());
        assert!(check_publish_command_in_dir("npm", &s(&["publish", "--help"]), &dir).is_ok());
        assert!(check_publish_command_in_dir("npm", &s(&["publish", "-h"]), &dir).is_ok());
        assert!(check_publish_command_in_dir("pnpm", &s(&["run", "publish"]), &dir).is_ok());
        assert!(check_publish_command_in_dir("pnpm", &s(&["publish", "--help"]), &dir).is_ok());
        assert!(check_publish_command_in_dir("yarn", &s(&["publish"]), &dir).is_ok());
        assert!(check_publish_command_in_dir("cargo", &s(&["publish"]), &dir).is_ok());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolves_target_directory_from_positional_and_flags() {
        let dir = temp_dir("target-dirs");
        let sub = dir.join("packages/wasm");
        fs::create_dir_all(&sub).unwrap();
        fs::write(
            dir.join("package.json"),
            r#"{ "name": "root", "private": true }"#,
        )
        .unwrap();
        fs::write(
            sub.join("package.json"),
            r#"{
  "name": "@8h/wasm",
  "dependencies": { "@8h/decoder": "workspace:*", "local": "file:../local" }
}"#,
        )
        .unwrap();

        // Positional folder argument after publish (with flags before/after).
        assert!(
            check_publish_command_in_dir("npm", &s(&["publish", "packages/wasm"]), &dir).is_err()
        );
        assert!(
            check_publish_command_in_dir(
                "npm",
                &s(&[
                    "publish",
                    "--access",
                    "public",
                    "--tag",
                    "next",
                    "packages/wasm"
                ]),
                &dir
            )
            .is_err()
        );
        assert!(
            check_publish_command_in_dir(
                "npm",
                &s(&["publish", "packages/wasm", "--access", "public"]),
                &dir
            )
            .is_err()
        );

        // --prefix / -C / -w flags for npm (including repeated --prefix last-wins).
        assert!(
            check_publish_command_in_dir(
                "npm",
                &s(&["--prefix", "packages/wasm", "publish"]),
                &dir
            )
            .is_err()
        );
        assert!(
            check_publish_command_in_dir(
                "npm",
                &s(&[
                    "--prefix",
                    "packages/other",
                    "--prefix",
                    "packages/wasm",
                    "publish"
                ]),
                &dir
            )
            .is_err()
        );
        assert!(
            check_publish_command_in_dir("npm", &s(&["--prefix=packages/wasm", "publish"]), &dir)
                .is_err()
        );
        assert!(
            check_publish_command_in_dir("npm", &s(&["-C", "packages/wasm", "publish"]), &dir)
                .is_err()
        );
        assert!(
            check_publish_command_in_dir("npm", &s(&["-C=packages/wasm", "publish"]), &dir)
                .is_err()
        );
        assert!(
            check_publish_command_in_dir("npm", &s(&["-w", "packages/wasm", "publish"]), &dir)
                .is_err()
        );
        assert!(
            check_publish_command_in_dir(
                "npm",
                &s(&["--workspace=packages/wasm", "publish"]),
                &dir
            )
            .is_err()
        );

        // --dir / -C flags for pnpm.
        assert!(
            check_publish_command_in_dir("pnpm", &s(&["--dir", "packages/wasm", "publish"]), &dir)
                .is_err()
        );
        assert!(
            check_publish_command_in_dir("pnpm", &s(&["--dir=packages/wasm", "publish"]), &dir)
                .is_err()
        );
        assert!(
            check_publish_command_in_dir("pnpm", &s(&["-C", "packages/wasm", "publish"]), &dir)
                .is_err()
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn unknown_value_taking_flags_do_not_bypass_cwd_check() {
        let dir = temp_dir("unknown-flag-bypass");
        fs::write(
            dir.join("package.json"),
            r#"{
  "name": "@8h/wasm",
  "dependencies": { "@8h/decoder": "workspace:*" }
}"#,
        )
        .unwrap();

        // Both known npm flags (--cpu) and completely unknown flags (--future-opt val)
        // must not cause `val` to override cwd and fail open.
        assert!(
            check_publish_command_in_dir("npm", &s(&["publish", "--cpu", "x64"]), &dir).is_err()
        );
        assert!(
            check_publish_command_in_dir("npm", &s(&["publish", "--future-opt", "some-val"]), &dir)
                .is_err()
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolves_npm_named_workspaces_and_all_workspaces_flag() {
        let dir = temp_dir("npm-workspaces");
        let wasm = dir.join("packages/wasm");
        let private_pkg = dir.join("packages/internal");
        fs::create_dir_all(&wasm).unwrap();
        fs::create_dir_all(&private_pkg).unwrap();
        fs::write(
            dir.join("package.json"),
            r#"{
  "name": "root",
  "private": true,
  "workspaces": ["packages/*"]
}"#,
        )
        .unwrap();
        fs::write(
            wasm.join("package.json"),
            r#"{
  "name": "@8h/wasm",
  "dependencies": { "@8h/decoder": "workspace:*" }
}"#,
        )
        .unwrap();
        fs::write(
            private_pkg.join("package.json"),
            r#"{
  "name": "@8h/internal",
  "private": true,
  "dependencies": { "@8h/decoder": "file:../decoder" }
}"#,
        )
        .unwrap();

        // Named workspace via -w / --workspace.
        let err = check_publish_command_in_dir("npm", &s(&["-w", "@8h/wasm", "publish"]), &dir)
            .unwrap_err();
        assert_eq!(err.package_name.as_deref(), Some("@8h/wasm"));

        assert!(
            check_publish_command_in_dir("npm", &s(&["publish", "--workspace=@8h/wasm"]), &dir)
                .is_err()
        );

        // --workspaces / -ws checks public workspace packages.
        assert!(
            check_publish_command_in_dir("npm", &s(&["publish", "--workspaces"]), &dir).is_err()
        );
        assert!(check_publish_command_in_dir("npm", &s(&["publish", "-ws"]), &dir).is_err());

        // When all public workspaces are clean, private workspace packages must not cause false positives.
        fs::write(
            wasm.join("package.json"),
            r#"{
  "name": "@8h/wasm",
  "dependencies": { "@8h/decoder": "^0.1.4" }
}"#,
        )
        .unwrap();
        assert!(
            check_publish_command_in_dir("npm", &s(&["publish", "--workspaces"]), &dir).is_ok()
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolves_pnpm_recursive_filter_and_publish_config_directory() {
        let dir = temp_dir("pnpm-workspaces");
        let wasm = dir.join("packages/wasm");
        let dist = wasm.join("dist");
        let private_pkg = dir.join("packages/private-tool");
        fs::create_dir_all(&dist).unwrap();
        fs::create_dir_all(&private_pkg).unwrap();

        fs::write(
            dir.join("pnpm-workspace.yaml"),
            "packages:\n  - 'packages/*'\n  - '!packages/ignored'\n",
        )
        .unwrap();
        fs::write(
            dir.join("package.json"),
            r#"{ "name": "root", "private": true }"#,
        )
        .unwrap();
        fs::write(
            wasm.join("package.json"),
            r#"{
  "name": "@8h/wasm",
  "dependencies": { "local-dep": "file:../local" }
}"#,
        )
        .unwrap();
        fs::write(
            private_pkg.join("package.json"),
            r#"{
  "name": "@8h/private-tool",
  "private": true,
  "dependencies": { "local-dep": "link:../local" }
}"#,
        )
        .unwrap();

        // pnpm -r publish and pnpm --filter publish.
        assert!(check_publish_command_in_dir("pnpm", &s(&["-r", "publish"]), &dir).is_err());
        assert!(
            check_publish_command_in_dir("pnpm", &s(&["publish", "--recursive"]), &dir).is_err()
        );
        assert!(
            check_publish_command_in_dir("pnpm", &s(&["--filter", "@8h/wasm", "publish"]), &dir)
                .is_err()
        );
        assert!(
            check_publish_command_in_dir("pnpm", &s(&["-F", "./packages/wasm", "publish"]), &dir)
                .is_err()
        );
        assert!(
            check_publish_command_in_dir("pnpm", &s(&["--filter=@8h/*...", "publish"]), &dir)
                .is_err()
        );

        // publishConfig.directory: if dist/package.json exists and is clean, pnpm publish is allowed;
        // if dist/package.json has a blocked protocol, pnpm publish is blocked.
        fs::write(
            wasm.join("package.json"),
            r#"{
  "name": "@8h/wasm",
  "publishConfig": { "directory": "dist" },
  "dependencies": { "local-dep": "file:../local" }
}"#,
        )
        .unwrap();
        fs::write(
            dist.join("package.json"),
            r#"{
  "name": "@8h/wasm",
  "dependencies": { "@8h/decoder": "^0.1.4" }
}"#,
        )
        .unwrap();
        assert!(check_publish_command_in_dir("pnpm", &s(&["publish"]), &wasm).is_ok());
        assert!(check_publish_command_in_dir("pnpm", &s(&["-r", "publish"]), &dir).is_ok());

        fs::write(
            dist.join("package.json"),
            r#"{
  "name": "@8h/wasm",
  "dependencies": { "bad-dist-dep": "file:../local" }
}"#,
        )
        .unwrap();
        let err = check_publish_command_in_dir("pnpm", &s(&["publish"]), &wasm).unwrap_err();
        assert_eq!(err.manifest_path, dist.join("package.json"));
        assert_eq!(err.violations[0].dependency, "bad-dist-dep");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn handles_edge_cases_safely_without_panicking() {
        let dir = temp_dir("edge-cases");

        // Missing package.json -> Ok (let npm/pnpm report ENOENT).
        assert!(check_publish_command_in_dir("npm", &s(&["publish"]), &dir).is_ok());

        // Malformed JSON -> Ok (let npm/pnpm report JSON error).
        fs::write(dir.join("package.json"), "{ not valid json").unwrap();
        assert!(check_publish_command_in_dir("npm", &s(&["publish"]), &dir).is_ok());

        // Non-string values, whitespace, uppercase protocols, multibyte UTF-8 specifiers.
        fs::write(
            dir.join("package.json"),
            r#"{
  "dependencies": {
    "non-string": 123,
    "utf8-spec": "🚀🌟✨",
    "padded-ws": "  WORKSPACE:*  "
  }
}"#,
        )
        .unwrap();
        let err = check_publish_command_in_dir("npm", &s(&["publish"]), &dir).unwrap_err();
        assert_eq!(err.violations.len(), 1);
        assert_eq!(err.violations[0].dependency, "padded-ws");
        assert_eq!(err.violations[0].protocol, "workspace:");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn non_tarball_existing_file_and_pnpm_stage_and_path_glob_filter_are_guarded() {
        let dir = temp_dir("correctness-pass");
        fs::create_dir_all(dir.join("packages/wasm")).unwrap();
        fs::write(dir.join("README.md"), "readme\n").unwrap();
        fs::write(
            dir.join("pnpm-workspace.yaml"),
            "packages:\n  - 'packages/*'\n",
        )
        .unwrap();
        fs::write(
            dir.join("package.json"),
            r#"{"name": "root", "dependencies": {"@8h/decoder": "workspace:*"}}"#,
        )
        .unwrap();
        fs::write(
            dir.join("packages/wasm/package.json"),
            r#"{"name": "@8h/wasm", "dependencies": {"local-dep": "file:../local"}}"#,
        )
        .unwrap();

        // 1. Existing non-tarball file after unknown flag must NOT bypass the guard.
        let err = check_publish_command_in_dir(
            "npm",
            &s(&["publish", "--future-opt", "README.md"]),
            &dir,
        )
        .unwrap_err();
        assert_eq!(err.violations[0].protocol, "workspace:");

        // 2. `pnpm stage publish` is guarded just like `pnpm publish`.
        let err = check_publish_command_in_dir(
            "pnpm",
            &s(&["stage", "publish"]),
            &dir.join("packages/wasm"),
        )
        .unwrap_err();
        assert_eq!(err.violations[0].protocol, "file:");

        // 3. `pnpm --filter ./packages/* publish` expands path globs.
        let err = check_publish_command_in_dir(
            "pnpm",
            &s(&["--filter", "./packages/*", "publish"]),
            &dir,
        )
        .unwrap_err();
        assert_eq!(err.package_name.as_deref(), Some("@8h/wasm"));
        assert_eq!(err.violations[0].protocol, "file:");

        let _ = fs::remove_dir_all(&dir);
    }
}
