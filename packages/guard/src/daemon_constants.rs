pub const ACTIVE_ENV: &str = "PULK_GUARD_ACTIVE";
pub const DAEMON_STATE_FILENAME: &str = "daemon.state";
pub const CUSTOM_CA_ENV_KEYS: &[&str] = &[
    "SSL_CERT_FILE",
    "CURL_CA_BUNDLE",
    "REQUESTS_CA_BUNDLE",
    "PIP_CERT",
    "CARGO_HTTP_CAINFO",
    "GIT_SSL_CAINFO",
    "npm_config_cafile",
    "YARN_HTTPS_CA_FILE_PATH",
];
