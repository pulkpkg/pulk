use std::{
    fs,
    net::TcpListener,
    os::unix::fs::{PermissionsExt, symlink},
    path::PathBuf,
    process::Command,
    sync::atomic::{AtomicU64, Ordering},
};

fn pg_bin() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_pg"))
}

fn temp_dir(prefix: &str) -> PathBuf {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let dir = std::env::temp_dir().join(format!(
        "pg-cli-test-{prefix}-{}-{}",
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn cli_activate_and_env_and_passthrough_and_warm_attach() {
    let ver = Command::new(pg_bin()).arg("--version").output().unwrap();
    assert!(ver.status.success());
    assert!(String::from_utf8_lossy(&ver.stdout).starts_with("pg "));

    let st = Command::new(pg_bin()).arg("status").output().unwrap();
    assert!(st.status.success());

    let act = Command::new(pg_bin())
        .args(["activate", "zsh"])
        .output()
        .unwrap();
    assert!(act.status.success());
    let act_out = String::from_utf8_lossy(&act.stdout);
    assert!(act_out.starts_with("eval \"$("));
    assert!(act_out.contains("env zsh"));

    let pass = Command::new(pg_bin())
        .env("PULK_GUARD_ACTIVE", "1")
        .args(["--", "/bin/echo", "passthrough-ok"])
        .output()
        .unwrap();
    assert!(pass.status.success());
    assert_eq!(
        String::from_utf8_lossy(&pass.stdout).trim(),
        "passthrough-ok"
    );

    let home = temp_dir("live");
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    fs::write(
        home.join("daemon.state"),
        format!("PID=1\nURL=http://127.0.0.1:{port}\nCA=/tmp/ca.crt\nBUNDLE=/tmp/b.pem\n"),
    )
    .unwrap();

    let env_out = Command::new(pg_bin())
        .env("PULK_GUARD_HOME", &home)
        .args(["env", "fish"])
        .output()
        .unwrap();
    assert!(env_out.status.success());
    assert!(String::from_utf8_lossy(&env_out.stdout).contains(&format!("127.0.0.1:{port}")));

    let warm = Command::new(pg_bin())
        .env_clear()
        .env("PATH", "/bin:/usr/bin")
        .env("PULK_GUARD_HOME", &home)
        .env("NODE_OPTIONS", "--inspect")
        .args(["--", "/bin/echo", "warm-ok"])
        .output()
        .unwrap();
    assert!(warm.status.success());
    assert_eq!(String::from_utf8_lossy(&warm.stdout).trim(), "warm-ok");

    // Multicall symlink invocation
    let shim_dir = home.join("shims");
    fs::create_dir_all(&shim_dir).unwrap();
    let echo_shim = shim_dir.join("echo");
    symlink(pg_bin(), &echo_shim).unwrap();
    let shim_out = Command::new(&echo_shim)
        .env_clear()
        .env("PULK_GUARD_HOME", &home)
        .env("PATH", format!("{}:/bin:/usr/bin", shim_dir.display()))
        .arg("multicall-ok")
        .output()
        .unwrap();
    assert!(shim_out.status.success());
    assert_eq!(
        String::from_utf8_lossy(&shim_out.stdout).trim(),
        "multicall-ok"
    );

    // Multicall missing binary on PATH
    let missing_shim = shim_dir.join("no-such-pg-tool");
    symlink(pg_bin(), &missing_shim).unwrap();
    let missing_out = Command::new(&missing_shim)
        .env_clear()
        .env("PATH", "/bin:/usr/bin")
        .output()
        .unwrap();
    assert!(!missing_out.status.success());

    // Missing daemon binary returns error on no-args
    let no_args = Command::new(pg_bin()).output().unwrap();
    assert!(!no_args.status.success());

    // Fallback to sibling pulk-guard when HTTPS_PROXY forces isolated mode
    let bin_dir = home.join("bin");
    fs::create_dir_all(&bin_dir).unwrap();
    let pg_copy = bin_dir.join("pg");
    fs::copy(pg_bin(), &pg_copy).unwrap();
    let fake_daemon = bin_dir.join("pulk-guard");
    fs::write(&fake_daemon, "#!/bin/sh\necho fallback-ok:$*\n").unwrap();
    fs::set_permissions(&fake_daemon, fs::Permissions::from_mode(0o755)).unwrap();

    let fb = Command::new(&pg_copy)
        .env_remove("PULK_GUARD_ACTIVE")
        .env("HTTPS_PROXY", "http://127.0.0.1:9999")
        .args(["--", "/bin/echo", "hi"])
        .output()
        .unwrap();
    assert!(fb.status.success());
    assert_eq!(
        String::from_utf8_lossy(&fb.stdout).trim(),
        "fallback-ok:-- /bin/echo hi"
    );

    let fb_pulk_org = Command::new(&pg_copy)
        .env_remove("PULK_GUARD_ACTIVE")
        .env("PULK_ORG_SLUG", "acme-team")
        .args(["/bin/echo", "hi"])
        .output()
        .unwrap();
    assert!(fb_pulk_org.status.success());
    assert_eq!(
        String::from_utf8_lossy(&fb_pulk_org.stdout).trim(),
        "fallback-ok:-- /bin/echo hi"
    );

    // SOCKET_ORG_SLUG forces isolated mode and prepends `--` when omitted.
    let fb_org_direct = Command::new(&pg_copy)
        .env_remove("PULK_GUARD_ACTIVE")
        .env("SOCKET_ORG_SLUG", "acme-team")
        .args(["/bin/echo", "hi"])
        .output()
        .unwrap();
    assert!(fb_org_direct.status.success());
    assert_eq!(
        String::from_utf8_lossy(&fb_org_direct.stdout).trim(),
        "fallback-ok:-- /bin/echo hi"
    );

    let fb_org_exec = Command::new(&pg_copy)
        .env_remove("PULK_GUARD_ACTIVE")
        .env("SOCKET_CLI_ORG_SLUG", "acme-team")
        .args(["exec", "/bin/echo", "hi"])
        .output()
        .unwrap();
    assert!(fb_org_exec.status.success());
    assert_eq!(
        String::from_utf8_lossy(&fb_org_exec.stdout).trim(),
        "fallback-ok:-- /bin/echo hi"
    );

    // No-args with sibling pulk-guard forwards to daemon binary
    let fb_no_args = Command::new(&pg_copy).output().unwrap();
    assert!(fb_no_args.status.success());

    // HOME fallback for data_dir when PULK_GUARD_HOME is unset
    let fake_home = home.join("userhome");
    fs::create_dir_all(fake_home.join(".pulk/guard")).unwrap();
    fs::write(
        fake_home.join(".pulk/guard/daemon.state"),
        format!("PID=1\nURL=http://127.0.0.1:{port}\nCA=/tmp/ca.crt\nBUNDLE=/tmp/b.pem\n"),
    )
    .unwrap();
    let home_env = Command::new(pg_bin())
        .env_clear()
        .env("HOME", &fake_home)
        .args(["env", "zsh"])
        .output()
        .unwrap();
    assert!(home_env.status.success());

    let _ = fs::remove_dir_all(home);
}
