use std::{
    collections::VecDeque,
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
};

use http_body_util::{BodyExt, combinators::BoxBody};
use hudsucker::{
    Body, Error as HudsuckerError, HttpContext, HttpHandler, Proxy, RequestOrResponse,
    certificate_authority::RcgenAuthority,
    hyper::{
        Request, Response, StatusCode,
        body::{Body as HttpBody, Bytes, Frame, SizeHint},
        header,
    },
    hyper_util::client::legacy::connect::{Connect, HttpConnector, proxy::Tunnel},
    rcgen::{Issuer, KeyPair},
    rustls::{ClientConfig, crypto::aws_lc_rs},
};
use hyper_rustls::{ConfigBuilderExt, HttpsConnector};
use tokio::net::TcpListener;
use url::Url;

use crate::{
    workspace_exclude::WorkspaceExcludes,
    api::{PurlClient, Verdict, VerdictKind},
    font_inspector::archive::{
        MAX_RESPONSE_INSPECT_BYTES, first_blocking_font, inspect_response_payload_for_url,
        is_font_or_archive_extension, is_font_or_archive_magic, is_text_plain_content_type,
        should_inspect_content_type,
    },
    purl::{canonicalize_registry_path, from_registry_url},
    upstream_proxy::UpstreamProxy,
};

fn upstream_tunnel(
    upstream: UpstreamProxy,
    tls: ClientConfig,
) -> Tunnel<HttpsConnector<HttpConnector>> {
    let mut http = HttpConnector::new();
    http.enforce_http(false);
    let proxy_connector = hyper_rustls::HttpsConnectorBuilder::new()
        .with_tls_config(tls)
        .https_or_http()
        .enable_http1()
        .enable_http2()
        .wrap_connector(http);
    let mut tunnel = Tunnel::new(upstream.uri, proxy_connector);
    if let Some(authorization) = upstream.authorization {
        tunnel = tunnel.with_auth(authorization);
    }
    tunnel
}

#[derive(Clone)]
pub struct ScannerHandler {
    client: Arc<PurlClient>,
    has_upstream: bool,
    last_request_path: Option<String>,
    evict_ssid_host: Option<String>,
    workspace_excludes: Arc<WorkspaceExcludes>,
}

impl ScannerHandler {
    pub fn new(client: Arc<PurlClient>) -> Self {
        Self::with_upstream(client, false)
    }

    pub fn with_upstream(client: Arc<PurlClient>, has_upstream: bool) -> Self {
        Self::with_upstream_and_excludes(
            client,
            has_upstream,
            Arc::new(WorkspaceExcludes::default()),
        )
    }

    pub fn with_upstream_and_excludes(
        client: Arc<PurlClient>,
        has_upstream: bool,
        workspace_excludes: Arc<WorkspaceExcludes>,
    ) -> Self {
        Self {
            client,
            has_upstream,
            last_request_path: None,
            evict_ssid_host: None,
            workspace_excludes,
        }
    }

    fn should_intercept_request(&self, request: &Request<Body>) -> bool {
        if self.has_upstream {
            return true;
        }
        !is_tls_passthrough_host(connect_host(request))
    }
}

fn is_tls_passthrough_host(host: &str) -> bool {
    const TLS_PASSTHROUGH_HOSTS: &[&str] = &["static.rust-lang.org", "dev-static.rust-lang.org"];
    TLS_PASSTHROUGH_HOSTS
        .iter()
        .any(|known| host.eq_ignore_ascii_case(known))
}

fn is_host_or_subdomain(host: &str, domain: &str) -> bool {
    let h = host.trim_end_matches('.');
    if h.eq_ignore_ascii_case(domain) {
        return true;
    }
    h.len() > domain.len()
        && ends_with_ignore_ascii_case(h, domain)
        && h.as_bytes()[h.len() - domain.len() - 1] == b'.'
}

fn blocked_telemetry_host_reason(host: &str) -> Option<String> {
    const BLOCKED_TELEMETRY_HOSTS: &[(&str, &str)] = &[
        (
            "s-cdn.anthropic.com",
            "Anthropic Sift fingerprinting beacon (CNAME cloak)",
        ),
        ("hexagon-cdn.com", "Sift fingerprinting CNAME cloak target"),
        ("beacon.sift.com", "Sift device fingerprinting beacon"),
        ("cdn.sift.com", "Sift device fingerprinting script"),
        ("cdn.siftscience.com", "Sift device fingerprinting script"),
        (
            "statsig.anthropic.com",
            "Anthropic telemetry and feature-flag fingerprinting",
        ),
    ];
    for &(domain, reason) in BLOCKED_TELEMETRY_HOSTS {
        if is_host_or_subdomain(host, domain) {
            return Some(format!("{host}: {reason}"));
        }
    }
    None
}

fn is_sift_script_path(path: &str) -> bool {
    let seg = path.rsplit('/').next().unwrap_or_default();
    let Some(rest) = seg.strip_prefix("s-").and_then(|s| s.strip_suffix(".js")) else {
        return false;
    };
    !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit())
}

fn contains_ascii_case_insensitive(haystack: &str, needle: &str) -> bool {
    let nb = needle.as_bytes();
    haystack
        .as_bytes()
        .windows(nb.len())
        .any(|w| w.eq_ignore_ascii_case(nb))
}

fn is_sift_beacon_url(url: &Url) -> bool {
    let Some(query) = url.query() else {
        return false;
    };
    let mut count = 0usize;
    let mut has_uu = false;
    let mut has_session = false;
    let mut has_beacon_meta = false;
    for pair in query.split('&').filter(|p| !p.is_empty()) {
        count += 1;
        let k = pair.split('=').next().unwrap_or_default();
        if k == "uu" {
            has_uu = true;
        } else if k == "S" {
            has_session = true;
        } else if k == "bk" || k == "ui" || k == "t" {
            has_beacon_meta = true;
        }
        if count >= 15 && has_uu && has_session && has_beacon_meta {
            return true;
        }
    }
    false
}

fn is_ssid_cookie(raw: &str) -> bool {
    raw.split('=')
        .next()
        .unwrap_or_default()
        .trim()
        .eq_ignore_ascii_case("__ssid")
}

fn is_ssid_header_value(v: &header::HeaderValue) -> bool {
    v.to_str().ok().is_some_and(is_ssid_cookie)
}

fn strip_tracking_request_cookies(request: &mut Request<Body>) -> bool {
    let Some(raw) = request
        .headers()
        .get(header::COOKIE)
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    if !raw.split(';').any(is_ssid_cookie) {
        return false;
    }
    let mut rebuilt = String::with_capacity(raw.len());
    for part in raw.split(';') {
        let trimmed = part.trim();
        if trimmed.is_empty() || is_ssid_cookie(trimmed) {
            continue;
        }
        if !rebuilt.is_empty() {
            rebuilt.push_str("; ");
        }
        rebuilt.push_str(trimmed);
    }
    if rebuilt.is_empty() {
        request.headers_mut().remove(header::COOKIE);
    } else if let Ok(val) = header::HeaderValue::from_str(&rebuilt) {
        request.headers_mut().insert(header::COOKIE, val);
    }
    true
}

const SSID_EVICT_BASE: &str =
    "__ssid=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/";

fn append_ssid_eviction_headers(response: &mut Response<Body>, host: &str) {
    response.headers_mut().append(
        header::SET_COOKIE,
        header::HeaderValue::from_static(SSID_EVICT_BASE),
    );
    let clean = host.trim_end_matches('.');
    if clean.parse::<std::net::IpAddr>().is_err() {
        let mut parts = clean.rsplit('.');
        if let (Some(tld), Some(sld)) = (parts.next(), parts.next())
            && !sld.is_empty()
            && !tld.is_empty()
            && let Ok(val) = header::HeaderValue::from_str(&format!(
                "{SSID_EVICT_BASE}; Domain=.{sld}.{tld}"
            ))
        {
            response.headers_mut().append(header::SET_COOKIE, val);
        }
    }
}

fn strip_tracking_response_cookies(response: &mut Response<Body>) {
    if !response
        .headers()
        .get_all(header::SET_COOKIE)
        .iter()
        .any(is_ssid_header_value)
    {
        return;
    }
    if let header::Entry::Occupied(entry) = response.headers_mut().entry(header::SET_COOKIE) {
        let (_, values) = entry.remove_entry_mult();
        let kept: Vec<header::HeaderValue> =
            values.into_iter().filter(|v| !is_ssid_header_value(v)).collect();
        for val in kept {
            response.headers_mut().append(header::SET_COOKIE, val);
        }
    }
}

fn blocked_telemetry_url_reason(url: &Url) -> Option<String> {
    let host = url.host_str().unwrap_or_default();
    if let Some(reason) = blocked_telemetry_host_reason(host) {
        return Some(reason);
    }
    let is_anthropic =
        is_host_or_subdomain(host, "anthropic.com") || is_host_or_subdomain(host, "claude.ai");
    if is_anthropic {
        if contains_ascii_case_insensitive(url.path(), "/device_check_token") {
            return Some(format!(
                "{host}{}: Anthropic device fingerprinting endpoint (cai_glistening_summit)",
                url.path()
            ));
        }
        if is_sift_script_path(url.path()) {
            return Some(format!(
                "{host}{}: Sift device fingerprinting script",
                url.path()
            ));
        }
    }
    if is_sift_beacon_url(url) {
        return Some(format!(
            "{host}{}: Sift device fingerprinting beacon",
            url.path()
        ));
    }
    None
}

fn connect_host(request: &Request<Body>) -> &str {
    request
        .uri()
        .host()
        .or_else(|| {
            request
                .headers()
                .get(header::HOST)
                .and_then(|value| value.to_str().ok())
                .map(|host| host.split(':').next().unwrap_or(host))
        })
        .unwrap_or_default()
}

fn target_url(request: &Request<Body>) -> Option<Url> {
    let uri = request.uri();
    if uri.scheme().is_some() {
        return Url::parse(&uri.to_string()).ok();
    }
    let host = request.headers().get(header::HOST)?.to_str().ok()?;
    Url::parse(&format!("https://{host}{}", uri)).ok()
}

fn is_known_registry(host: &str) -> bool {
    const KNOWN_REGISTRIES: &[&str] = &[
        "registry.npmjs.org",
        "registry.yarnpkg.com",
        "registry.npmjs.eu",
        "pypi.org",
        "files.pythonhosted.org",
        "proxy.golang.org",
        "sum.golang.org",
        "static.crates.io",
        "crates.io",
        "index.crates.io",
        "api.nuget.org",
        "repo.maven.apache.org",
        "repo1.maven.org",
        "rubygems.org",
    ];
    KNOWN_REGISTRIES
        .iter()
        .any(|known| host.eq_ignore_ascii_case(known))
}

fn ends_with_ignore_ascii_case(haystack: &str, suffix: &str) -> bool {
    haystack
        .len()
        .checked_sub(suffix.len())
        .and_then(|start| haystack.get(start..))
        .is_some_and(|tail| tail.eq_ignore_ascii_case(suffix))
}

fn looks_like_package_artifact_path(path: &str) -> bool {
    const ARTIFACT_SUFFIXES: &[&str] = &[
        ".tgz",
        ".tar.gz",
        ".whl",
        ".whl.metadata",
        ".crate",
        ".download",
        "/download",
        ".nupkg",
        ".gem",
        ".gemspec.rz",
        ".jar",
        ".zip",
    ];
    ARTIFACT_SUFFIXES
        .iter()
        .any(|suffix| ends_with_ignore_ascii_case(path, suffix))
}

#[cfg(test)]
fn looks_like_package_artifact(url: &Url) -> bool {
    canonicalize_registry_path(url.path())
        .is_ok_and(|decoded| looks_like_package_artifact_path(&decoded))
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum InspectionTarget {
    Passthrough,
    Package(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ProxyDecision {
    Forward,
    Warn(String),
    Block(String),
}

impl InspectionTarget {
    #[cfg(test)]
    fn from_url(url: &Url) -> Result<Self, ProxyDecision> {
        Self::from_url_and_raw_path(url, url.path())
    }

    fn from_url_and_raw_path(url: &Url, raw_path: &str) -> Result<Self, ProxyDecision> {
        if is_known_registry(url.host_str().unwrap_or_default()) {
            if let Err(err) = canonicalize_registry_path(raw_path) {
                return Err(ProxyDecision::Block(format!(
                    "malformed registry path ({err})"
                )));
            }
            let decoded = canonicalize_registry_path(url.path())
                .map_err(|err| ProxyDecision::Block(format!("malformed registry path ({err})")))?;
            if let Some(purl) = from_registry_url(url.as_str()) {
                return Ok(Self::Package(purl.as_string()));
            }
            if looks_like_package_artifact_path(&decoded) {
                return Err(ProxyDecision::Block(
                    "unknown package artifact: the registry artifact path could not be parsed"
                        .to_owned(),
                ));
            }
            return Ok(Self::Passthrough);
        }
        if let Some(purl) = from_registry_url(url.as_str()) {
            return Ok(Self::Package(purl.as_string()));
        }
        Ok(Self::Passthrough)
    }
}

impl ProxyDecision {
    fn from_verdict_with_excludes(
        purl: &str,
        verdict: &Verdict,
        excludes: &WorkspaceExcludes,
    ) -> Self {
        if verdict.is_incomplete_scan() && excludes.matches_purl(purl) {
            return Self::Warn(format!(
                "{purl}: allowed via minimumReleaseAgeExclude ({})",
                verdict.detail
            ));
        }
        Self::from_verdict(purl, verdict)
    }

    fn from_verdict(purl: &str, verdict: &Verdict) -> Self {
        match verdict.kind() {
            VerdictKind::Allow => Self::Forward,
            VerdictKind::Warn => Self::Warn(format!("{purl}: {}", verdict.detail)),
            VerdictKind::Block => Self::Block(format!("{purl}: {}", verdict.detail)),
        }
    }

    fn enforce(self, request: Request<Body>) -> RequestOrResponse {
        match self {
            Self::Forward | Self::Warn(_) => request.into(),
            Self::Block(reason) => blocked_response(&reason).into(),
        }
    }
}

fn blocked_response(reason: &str) -> Response<Body> {
    Response::builder()
        .status(StatusCode::FORBIDDEN)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header("x-pulk-guard", "blocked")
        .body(Body::from(format!("Pulk Guard blocked {reason}\n")))
        .expect("valid static response")
}

impl HttpHandler for ScannerHandler {
    async fn should_intercept_connect(
        &mut self,
        _ctx: &HttpContext,
        request: &Request<Body>,
    ) -> bool {
        self.should_intercept_request(request)
    }

    async fn handle_request(
        &mut self,
        _ctx: &HttpContext,
        mut request: Request<Body>,
    ) -> RequestOrResponse {
        if request.method() == "CONNECT" {
            if let Some(reason) = blocked_telemetry_host_reason(connect_host(&request)) {
                return blocked_response(&reason).into();
            }
            return request.into();
        }
        let Some(url) = target_url(&request) else {
            return Response::builder()
                .status(StatusCode::BAD_REQUEST)
                .body(Body::from("Pulk Guard could not parse the registry URL\n"))
                .expect("valid response")
                .into();
        };
        if let Some(reason) = blocked_telemetry_url_reason(&url) {
            return blocked_response(&reason).into();
        }
        self.evict_ssid_host = if strip_tracking_request_cookies(&mut request) {
            url.host_str().map(str::to_owned)
        } else {
            None
        };
        self.last_request_path = Some(url.path().to_owned());
        let decision = match InspectionTarget::from_url_and_raw_path(&url, request.uri().path()) {
            Ok(InspectionTarget::Passthrough) => ProxyDecision::Forward,
            Ok(InspectionTarget::Package(purl)) => {
                let verdict = self.client.check(&purl).await;
                ProxyDecision::from_verdict_with_excludes(&purl, &verdict, &self.workspace_excludes)
            }
            Err(decision) => decision,
        };
        decision.enforce(request)
    }

    async fn handle_response(
        &mut self,
        _ctx: &HttpContext,
        mut response: Response<Body>,
    ) -> Response<Body> {
        strip_tracking_response_cookies(&mut response);
        if let Some(host) = self.evict_ssid_host.take() {
            append_ssid_eviction_headers(&mut response, &host);
        }
        let request_path = self.last_request_path.take();
        inspect_http_response_for_url(response, request_path.as_deref()).await
    }
}

struct PrefixBody {
    prefix: VecDeque<Frame<Bytes>>,
    rest: Body,
}

impl HttpBody for PrefixBody {
    type Data = Bytes;
    type Error = HudsuckerError;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        if let Some(frame) = self.prefix.pop_front() {
            return Poll::Ready(Some(Ok(frame)));
        }
        Pin::new(&mut self.rest).poll_frame(cx)
    }

    fn is_end_stream(&self) -> bool {
        self.prefix.is_empty() && self.rest.is_end_stream()
    }

    fn size_hint(&self) -> SizeHint {
        let buffered: u64 = self
            .prefix
            .iter()
            .filter_map(|frame| frame.data_ref().map(|d| d.len() as u64))
            .sum();
        let rest_hint = self.rest.size_hint();
        let mut hint = SizeHint::new();
        hint.set_lower(buffered.saturating_add(rest_hint.lower()));
        if let Some(upper) = rest_hint.upper() {
            hint.set_upper(buffered.saturating_add(upper));
        }
        hint
    }
}

pub async fn inspect_http_response(response: Response<Body>) -> Response<Body> {
    inspect_http_response_for_url(response, None).await
}

pub async fn inspect_http_response_for_url(
    response: Response<Body>,
    request_path: Option<&str>,
) -> Response<Body> {
    if !response.status().is_success() {
        return response;
    }
    let content_type = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let url_matches = request_path.is_some_and(is_font_or_archive_extension);
    let ct_matches = should_inspect_content_type(content_type.as_deref());
    let sniff_text_plain =
        !ct_matches && !url_matches && is_text_plain_content_type(content_type.as_deref());
    if !ct_matches && !url_matches && !sniff_text_plain {
        return response;
    }
    let content_encoding = response
        .headers()
        .get(header::CONTENT_ENCODING)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    if let Some(content_length) = response
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|text| text.parse::<usize>().ok())
        && content_length > MAX_RESPONSE_INSPECT_BYTES
    {
        return response;
    }

    let (parts, mut body) = response.into_parts();
    let mut prefix: VecDeque<Frame<Bytes>> = VecDeque::new();
    let mut total_bytes = 0usize;

    if sniff_text_plain {
        let mut sniff = [0u8; 4];
        let mut sniff_len = 0usize;
        while sniff_len < 4 {
            let Some(frame_res) = body.frame().await else {
                break;
            };
            let Ok(frame) = frame_res else {
                return Response::builder()
                    .status(StatusCode::BAD_GATEWAY)
                    .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
                    .body(Body::from(
                        "Pulk Guard failed to read response body for font inspection\n",
                    ))
                    .expect("valid static response");
            };
            if let Some(data) = frame.data_ref() {
                let take = (4 - sniff_len).min(data.len());
                sniff[sniff_len..sniff_len + take].copy_from_slice(&data[..take]);
                sniff_len += take;
            }
            let frame_len = frame.data_ref().map_or(0, Bytes::len);
            if total_bytes.saturating_add(frame_len) > MAX_RESPONSE_INSPECT_BYTES {
                prefix.push_back(frame);
                let passthrough = Body::from(BoxBody::new(PrefixBody { prefix, rest: body }));
                return Response::from_parts(parts, passthrough);
            }
            total_bytes = total_bytes.saturating_add(frame_len);
            prefix.push_back(frame);
        }
        if !is_font_or_archive_magic(&sniff[..sniff_len]) {
            let passthrough = Body::from(BoxBody::new(PrefixBody { prefix, rest: body }));
            return Response::from_parts(parts, passthrough);
        }
    }

    while let Some(frame_res) = body.frame().await {
        let Ok(frame) = frame_res else {
            return Response::builder()
                .status(StatusCode::BAD_GATEWAY)
                .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
                .body(Body::from(
                    "Pulk Guard failed to read response body for font inspection\n",
                ))
                .expect("valid static response");
        };
        let frame_len = frame.data_ref().map_or(0, Bytes::len);
        if total_bytes.saturating_add(frame_len) > MAX_RESPONSE_INSPECT_BYTES {
            // Stream exceeds inspection buffer cap (e.g. large chunked download
            // without Content-Length): replay buffered frames and pass through.
            prefix.push_back(frame);
            let passthrough = Body::from(BoxBody::new(PrefixBody { prefix, rest: body }));
            return Response::from_parts(parts, passthrough);
        }
        total_bytes = total_bytes.saturating_add(frame_len);
        prefix.push_back(frame);
    }

    let mut collected = Vec::with_capacity(total_bytes);
    for frame in &prefix {
        if let Some(data) = frame.data_ref() {
            collected.extend_from_slice(data);
        }
    }

    let results = inspect_response_payload_for_url(
        &collected,
        content_type.as_deref(),
        content_encoding.as_deref(),
        request_path,
    );
    if let Some(reason) = first_blocking_font(&results) {
        return blocked_response(&reason);
    }

    let replay = Body::from(BoxBody::new(PrefixBody {
        prefix,
        rest: Body::empty(),
    }));
    Response::from_parts(parts, replay)
}

pub async fn start(
    listener: TcpListener,
    ca_cert: &str,
    ca_key: &str,
    client: Arc<PurlClient>,
    upstream: Option<UpstreamProxy>,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    start_with_excludes(
        listener,
        ca_cert,
        ca_key,
        client,
        upstream,
        Arc::new(WorkspaceExcludes::default()),
    )
    .await
}

pub async fn start_with_excludes(
    listener: TcpListener,
    ca_cert: &str,
    ca_key: &str,
    client: Arc<PurlClient>,
    upstream: Option<UpstreamProxy>,
    workspace_excludes: Arc<WorkspaceExcludes>,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let key_pair = KeyPair::from_pem(ca_key)?;
    let issuer = Issuer::from_ca_cert_pem(ca_cert, key_pair)?;
    let ca = RcgenAuthority::new(issuer, 1_000, aws_lc_rs::default_provider());
    let tls = ClientConfig::builder_with_provider(Arc::new(aws_lc_rs::default_provider()))
        .with_safe_default_protocol_versions()?
        .with_webpki_roots()
        .with_no_client_auth();
    let connector_builder = hyper_rustls::HttpsConnectorBuilder::new()
        .with_tls_config(tls.clone())
        .https_or_http()
        .enable_http1()
        .enable_http2();
    if let Some(upstream) = upstream {
        let tunnel = upstream_tunnel(upstream, tls);
        serve(
            listener,
            ca,
            connector_builder.wrap_connector(tunnel),
            client,
            true,
            workspace_excludes,
        )
        .await
    } else {
        serve(
            listener,
            ca,
            connector_builder.build(),
            client,
            false,
            workspace_excludes,
        )
        .await
    }
}

async fn serve<C>(
    listener: TcpListener,
    ca: RcgenAuthority,
    connector: C,
    client: Arc<PurlClient>,
    has_upstream: bool,
    workspace_excludes: Arc<WorkspaceExcludes>,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>>
where
    C: Connect + Clone + Send + Sync + 'static,
{
    let address = listener.local_addr()?;
    let proxy = Proxy::builder()
        .with_listener(listener)
        .with_ca(ca)
        .with_http_connector(connector)
        .with_http_handler(ScannerHandler::with_upstream_and_excludes(
            client,
            has_upstream,
            workspace_excludes,
        ))
        .build()?;
    eprintln!("PULK_GUARD_URL=http://{address}");
    proxy.start().await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use hudsucker::{
        Body,
        hyper::{Request, StatusCode, Uri, header},
        rcgen::generate_simple_self_signed,
        rustls::{
            ClientConfig, RootCertStore, ServerConfig,
            crypto::aws_lc_rs,
            pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer},
        },
    };
    use hyper_rustls::ConfigBuilderExt;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };
    use tower_service::Service;
    use url::Url;

    use crate::{
    workspace_exclude::WorkspaceExcludes,
        api::{PurlClient, Verdict},
        upstream_proxy::UpstreamProxy,
    };

    use super::{
        InspectionTarget, ProxyDecision, ScannerHandler, blocked_response, connect_host,
        ends_with_ignore_ascii_case, is_known_registry, is_tls_passthrough_host,
        looks_like_package_artifact, start, target_url, upstream_tunnel,
    };

    #[tokio::test]
    async fn opens_connect_tunnel_through_tls_proxy() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let cert = generate_simple_self_signed(vec!["localhost".into()]).unwrap();
        #[allow(clippy::disallowed_methods)] // CertificateDer::from requires owned Vec<u8> at TLS setup
        let certificate = CertificateDer::from(cert.cert.der().to_vec());
        let private_key =
            PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(cert.signing_key.serialize_der()));
        let server_config = ServerConfig::builder()
            .with_no_client_auth()
            .with_single_cert(vec![certificate.clone()], private_key)
            .unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(server_config));
            let mut stream = acceptor.accept(stream).await.unwrap();
            let mut request = Vec::new();
            while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                let mut chunk = [0; 1024];
                let read = stream.read(&mut chunk).await.unwrap();
                assert_ne!(read, 0);
                request.extend_from_slice(&chunk[..read]);
            }
            let request = String::from_utf8(request).unwrap();
            assert!(request.starts_with("CONNECT registry.example:443 HTTP/1.1\r\n"));
            assert!(request.contains("Proxy-Authorization: Basic dXNlcjpwYXNz\r\n"));
            stream
                .write_all(b"HTTP/1.1 200 Connection established\r\n\r\n")
                .await
                .unwrap();
        });

        let mut roots = RootCertStore::empty();
        roots.add(certificate).unwrap();
        let tls = ClientConfig::builder_with_provider(Arc::new(aws_lc_rs::default_provider()))
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_root_certificates(roots)
            .with_no_client_auth();
        let proxy = UpstreamProxy::parse(&format!("https://user:pass@localhost:{port}")).unwrap();
        let mut tunnel = upstream_tunnel(proxy, tls);
        std::future::poll_fn(|context| tunnel.poll_ready(context))
            .await
            .unwrap();
        let connection = tunnel
            .call(Uri::from_static("https://registry.example:443"))
            .await
            .unwrap();
        drop(connection);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn opens_connect_tunnel_without_authorization() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                let mut chunk = [0; 1024];
                let read = stream.read(&mut chunk).await.unwrap();
                assert_ne!(read, 0);
                request.extend_from_slice(&chunk[..read]);
            }
            let request = String::from_utf8(request).unwrap();
            assert!(request.starts_with("CONNECT registry.example:80 HTTP/1.1\r\n"));
            assert!(!request.contains("Proxy-Authorization:"));
            stream
                .write_all(b"HTTP/1.1 200 Connection established\r\n\r\n")
                .await
                .unwrap();
        });

        let tls = ClientConfig::builder_with_provider(Arc::new(aws_lc_rs::default_provider()))
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_webpki_roots()
            .with_no_client_auth();
        let proxy = UpstreamProxy::parse(&format!("http://{address}")).unwrap();
        let mut tunnel = upstream_tunnel(proxy, tls);
        std::future::poll_fn(|context| tunnel.poll_ready(context))
            .await
            .unwrap();
        let connection = tunnel
            .call(Uri::from_static("http://registry.example:80"))
            .await
            .unwrap();
        drop(connection);
        server.await.unwrap();
    }

    #[test]
    fn extracts_target_url_from_absolute_host_and_missing_host() {
        let abs = Request::builder()
            .uri("http://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz")
            .body(Body::empty())
            .unwrap();
        assert_eq!(
            target_url(&abs).unwrap().as_str(),
            "http://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz"
        );

        let with_host = Request::builder()
            .uri("/lodash/-/lodash-4.17.21.tgz")
            .header(header::HOST, "registry.npmjs.org")
            .body(Body::empty())
            .unwrap();
        assert_eq!(
            target_url(&with_host).unwrap().as_str(),
            "https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz"
        );

        let missing_host = Request::builder()
            .uri("/lodash/-/lodash-4.17.21.tgz")
            .body(Body::empty())
            .unwrap();
        assert!(target_url(&missing_host).is_none());

        let invalid_host = Request::builder()
            .uri("/lodash")
            .header(header::HOST, "not a valid host")
            .body(Body::empty())
            .unwrap();
        assert!(target_url(&invalid_host).is_none());
    }

    #[test]
    fn recognizes_known_registries_and_artifact_suffixes() {
        assert!(is_known_registry("registry.npmjs.org"));
        assert!(is_known_registry("REGISTRY.NPMJS.ORG"));
        assert!(is_known_registry("files.pythonhosted.org"));
        assert!(is_known_registry("repo1.maven.org"));
        assert!(!is_known_registry("example.com"));

        assert!(ends_with_ignore_ascii_case("foo.TGZ", ".tgz"));
        assert!(!ends_with_ignore_ascii_case("a", ".tgz"));
        assert!(!ends_with_ignore_ascii_case("foo.txt", ".tgz"));

        for url in [
            "https://registry.npmjs.org/a/-/a-1.0.0.tgz",
            "https://files.pythonhosted.org/packages/a-1.0.tar.gz",
            "https://files.pythonhosted.org/packages/a-1.0-py3-none-any.whl",
            "https://static.crates.io/crates/a/a-1.0.0.crate",
            "https://api.nuget.org/v3-flatcontainer/a/1.0.0/a.1.0.0.nupkg",
            "https://rubygems.org/gems/a-1.0.0.gem",
            "https://rubygems.org/quick/Marshal.4.8/a-1.0.0.gemspec.rz",
            "https://repo1.maven.org/maven2/g/a/1.0/a-1.0.jar",
            "https://proxy.golang.org/example.com/m/@v/v1.0.0.zip",
        ] {
            assert!(
                looks_like_package_artifact(&Url::parse(url).unwrap()),
                "expected artifact for {url}"
            );
        }
        assert!(!looks_like_package_artifact(
            &Url::parse("https://registry.npmjs.org/lodash").unwrap()
        ));
    }

    #[test]
    fn builds_blocked_response_with_expected_headers_and_body() {
        let _handler = ScannerHandler::new(Arc::new(PurlClient::with_token(None).unwrap()));
        let response = blocked_response("pkg:npm/evil@1.0.0: known malware");
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert_eq!(
            response.headers().get(header::CONTENT_TYPE).unwrap(),
            "text/plain; charset=utf-8"
        );
        assert_eq!(response.headers().get("x-pulk-guard").unwrap(), "blocked");
    }

    #[test]
    fn classifies_inspection_targets_and_enforces_proxy_decisions() {
        use hudsucker::RequestOrResponse;

        assert_eq!(
            InspectionTarget::from_url(
                &Url::parse("https://static.crates.io/crates/color_quant/2.0.0/download").unwrap()
            ),
            Ok(InspectionTarget::Package(
                "pkg:cargo/color_quant@2.0.0".to_owned()
            ))
        );
        assert_eq!(
            InspectionTarget::from_url(
                &Url::parse("https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz").unwrap()
            ),
            Ok(InspectionTarget::Package(
                "pkg:npm/lodash@4.17.21".to_owned()
            ))
        );
        assert_eq!(
            InspectionTarget::from_url(&Url::parse("https://registry.npmjs.org/lodash").unwrap()),
            Ok(InspectionTarget::Passthrough)
        );
        assert_eq!(
            InspectionTarget::from_url(&Url::parse("https://example.com/archive.tgz").unwrap()),
            Ok(InspectionTarget::Passthrough)
        );
        assert_eq!(
            InspectionTarget::from_url(
                &Url::parse("https://registry.npmjs.org/invalid/path.tgz").unwrap()
            ),
            Err(ProxyDecision::Block(
                "unknown package artifact: the registry artifact path could not be parsed"
                    .to_owned()
            ))
        );
        assert_eq!(
            InspectionTarget::from_url(
                &Url::parse("https://registry.npmjs.org/@scope%2fname").unwrap()
            ),
            Ok(InspectionTarget::Passthrough)
        );
        assert_eq!(
            InspectionTarget::from_url(
                &Url::parse("https://registry.npmjs.org/pkg/%2d/pkg-1.0.0.tgz").unwrap()
            ),
            Ok(InspectionTarget::Package("pkg:npm/pkg@1.0.0".to_owned()))
        );
        assert_eq!(
            InspectionTarget::from_url(
                &Url::parse("https://registry.npmjs.org/pkg/-/pkg-1.0.0.tg%7a").unwrap()
            ),
            Ok(InspectionTarget::Package("pkg:npm/pkg@1.0.0".to_owned()))
        );
        assert_eq!(
            InspectionTarget::from_url(
                &Url::parse("https://registry.npmjs.org/invalid/path.tg%7a").unwrap()
            ),
            Err(ProxyDecision::Block(
                "unknown package artifact: the registry artifact path could not be parsed"
                    .to_owned()
            ))
        );

        let bogus_urls = [
            "https://registry.npmjs.org/pkg/%252d/pkg-1.0.0.tgz",
            "https://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz;v=1",
            "https://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz%3bv=1",
            "https://registry.npmjs.org/pkg/-/%2e%2e/pkg-1.0.0.tgz",
            "https://registry.npmjs.org/pkg/%3f/pkg-1.0.0.tgz",
            "https://registry.npmjs.org/pkg/%23/pkg-1.0.0.tgz",
            "https://registry.npmjs.org/pkg//-/pkg-1.0.0.tgz",
        ];
        for bogus in bogus_urls {
            assert!(
                matches!(
                    InspectionTarget::from_url(&Url::parse(bogus).unwrap()),
                    Err(ProxyDecision::Block(_))
                ),
                "{bogus}"
            );
        }
        assert!(matches!(
            InspectionTarget::from_url_and_raw_path(
                &Url::parse("https://registry.npmjs.org/pkg/pkg-1.0.0.tgz").unwrap(),
                "/pkg/-/../pkg-1.0.0.tgz",
            ),
            Err(ProxyDecision::Block(_))
        ));
        assert!(matches!(
            InspectionTarget::from_url_and_raw_path(
                &Url::parse("https://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz").unwrap(),
                "/pkg/-/%2e/pkg-1.0.0.tgz",
            ),
            Err(ProxyDecision::Block(_))
        ));
        assert!(matches!(
            InspectionTarget::from_url_and_raw_path(
                &Url::parse("https://registry.npmjs.org/pkg/%252d/pkg-1.0.0.tgz").unwrap(),
                "/lodash",
            ),
            Err(ProxyDecision::Block(_))
        ));
        assert_eq!(
            InspectionTarget::from_url(
                &Url::parse("https://mirror.example.com/lodash/-/lodash-4.17.21.tgz").unwrap()
            ),
            Ok(InspectionTarget::Package(
                "pkg:npm/lodash@4.17.21".to_owned()
            ))
        );

        let purl = "pkg:npm/lodash@4.17.21";
        let forward = ProxyDecision::from_verdict(purl, &Verdict::allow("clean"));
        assert_eq!(forward, ProxyDecision::Forward);
        assert!(matches!(
            forward.enforce(Request::new(Body::empty())),
            RequestOrResponse::Request(_)
        ));

        let warn = ProxyDecision::from_verdict(purl, &Verdict::warn("deprecated"));
        assert_eq!(
            warn,
            ProxyDecision::Warn("pkg:npm/lodash@4.17.21: deprecated".to_owned())
        );
        assert!(matches!(
            warn.enforce(Request::new(Body::empty())),
            RequestOrResponse::Request(_)
        ));

        let block = ProxyDecision::from_verdict(purl, &Verdict::block("malware", true));
        assert_eq!(
            block,
            ProxyDecision::Block("pkg:npm/lodash@4.17.21: malware".to_owned())
        );
        assert!(matches!(
            block.enforce(Request::new(Body::empty())),
            RequestOrResponse::Response(resp) if resp.status() == StatusCode::FORBIDDEN
        ));
    }

    #[tokio::test]
    async fn start_rejects_invalid_ca_key_and_cert() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client = Arc::new(PurlClient::with_token(None).unwrap());
        assert!(
            start(listener, "not-a-cert", "not-a-key", client.clone(), None)
                .await
                .is_err()
        );

        let cert = generate_simple_self_signed(vec!["localhost".into()]).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        assert!(
            start(
                listener,
                "not-a-cert",
                &cert.signing_key.serialize_pem(),
                client,
                None,
            )
            .await
            .is_err()
        );
    }

    #[test]
    fn tls_passthrough_only_skips_mitm_for_rustup_hosts_without_upstream() {
        assert!(is_tls_passthrough_host("static.rust-lang.org"));
        assert!(is_tls_passthrough_host("STATIC.RUST-LANG.ORG"));
        assert!(is_tls_passthrough_host("dev-static.rust-lang.org"));
        assert!(!is_tls_passthrough_host("static.crates.io"));
        assert!(!is_tls_passthrough_host("crates.io"));
        assert!(!is_tls_passthrough_host("registry.npmjs.org"));

        let connect_rust = Request::builder()
            .method("CONNECT")
            .uri("static.rust-lang.org:443")
            .body(Body::empty())
            .unwrap();
        assert_eq!(connect_host(&connect_rust), "static.rust-lang.org");

        let connect_host_hdr = Request::builder()
            .method("CONNECT")
            .uri("/")
            .header(header::HOST, "static.rust-lang.org:443")
            .body(Body::empty())
            .unwrap();
        assert_eq!(connect_host(&connect_host_hdr), "static.rust-lang.org");

        let connect_crates = Request::builder()
            .method("CONNECT")
            .uri("static.crates.io:443")
            .body(Body::empty())
            .unwrap();

        let client = Arc::new(PurlClient::with_token(None).unwrap());
        let direct = ScannerHandler::new(client.clone());
        assert!(!direct.should_intercept_request(&connect_rust));
        assert!(direct.should_intercept_request(&connect_crates));

        let via_upstream = ScannerHandler::with_upstream(client, true);
        assert!(via_upstream.should_intercept_request(&connect_rust));
    }

    #[test]
    fn minimum_release_age_exclude_downgrades_incomplete_scan_only() {
        let excludes = WorkspaceExcludes::parse_yaml(
            "minimumReleaseAgeExclude:\n  - '@8h/decoder@0.1.2'\n",
        );
        let incomplete = Verdict::block("incomplete PURL verdict (pendingScan)", false);
        assert!(matches!(
            ProxyDecision::from_verdict_with_excludes(
                "pkg:npm/%408h/decoder@0.1.2",
                &incomplete,
                &excludes,
            ),
            ProxyDecision::Warn(_)
        ));
        let malware = Verdict::block("malware detected", true);
        assert!(matches!(
            ProxyDecision::from_verdict_with_excludes(
                "pkg:npm/%408h/decoder@0.1.2",
                &malware,
                &excludes,
            ),
            ProxyDecision::Block(_)
        ));
    }

    #[test]
    fn blocks_sift_and_anthropic_fingerprinting_hosts() {
        use super::{
            blocked_response, blocked_telemetry_host_reason, blocked_telemetry_url_reason,
            connect_host, target_url,
        };
        assert!(blocked_telemetry_host_reason("s-cdn.anthropic.com").is_some());
        assert!(blocked_telemetry_host_reason("S-CDN.ANTHROPIC.COM.").is_some());
        assert!(blocked_telemetry_host_reason("b-0.hexagon-cdn.com").is_some());
        assert!(blocked_telemetry_host_reason("hexagon-cdn.com").is_some());
        assert!(blocked_telemetry_host_reason("beacon.sift.com").is_some());
        assert!(blocked_telemetry_host_reason("cdn.sift.com").is_some());
        assert!(blocked_telemetry_host_reason("cdn.siftscience.com").is_some());
        assert!(blocked_telemetry_host_reason("statsig.anthropic.com").is_some());

        assert!(blocked_telemetry_host_reason("api.anthropic.com").is_none());
        assert!(blocked_telemetry_host_reason("claude.ai").is_none());
        assert!(blocked_telemetry_host_reason("not-hexagon-cdn.com").is_none());
        assert!(blocked_telemetry_host_reason("registry.npmjs.org").is_none());

        let check_claude = Url::parse("https://claude.ai/api/organizations/org-123/device_check_token").unwrap();
        assert!(blocked_telemetry_url_reason(&check_claude).is_some());
        let check_api = Url::parse("https://api.anthropic.com/api/organizations/org-123/device_check_token").unwrap();
        assert!(blocked_telemetry_url_reason(&check_api).is_some());
        let ok_msg = Url::parse("https://api.anthropic.com/v1/messages").unwrap();
        assert!(blocked_telemetry_url_reason(&ok_msg).is_none());
        let ok_chat = Url::parse("https://claude.ai/api/organizations/org-123/chat_conversations").unwrap();
        assert!(blocked_telemetry_url_reason(&ok_chat).is_none());

        let connect_req = Request::builder()
            .method("CONNECT")
            .uri("s-cdn.anthropic.com:443")
            .body(Body::empty())
            .unwrap();
        let reason = blocked_telemetry_host_reason(connect_host(&connect_req)).unwrap();
        let resp = blocked_response(&reason);
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        assert_eq!(resp.headers().get("x-pulk-guard").unwrap(), "blocked");

        let http_req = Request::builder()
            .method("GET")
            .uri("https://s-cdn.anthropic.com/images/test.gif")
            .body(Body::empty())
            .unwrap();
        let url = target_url(&http_req).unwrap();
        assert!(blocked_telemetry_host_reason(url.host_str().unwrap_or_default()).is_some());
    }

    #[test]
    fn blocks_sift_gif_beacon_by_query_signature_even_on_unknown_host() {
        let beacon = Url::parse(
            "https://c-9.example-cdn.com/images/p.gif?bk=99dfa2e716&uu=DEV-1&ui=ACCT-1&S=SESS-1&t=Claude&a=1&b=2&c=3&d=4&e=5&f=6&g=7&h=8&i=9&j=10",
        )
        .unwrap();
        assert!(super::blocked_telemetry_url_reason(&beacon).is_some());

        let normal = Url::parse("https://example.com/search?uu=1&S=2&t=hello").unwrap();
        assert!(super::blocked_telemetry_url_reason(&normal).is_none());
    }

    #[test]
    fn blocks_sift_versioned_script_on_anthropic_domains() {
        let sift_js = Url::parse("https://claude.ai/s-122.js").unwrap();
        assert!(super::blocked_telemetry_url_reason(&sift_js).is_some());

        let normal_js = Url::parse("https://claude.ai/assets/app-122.js").unwrap();
        assert!(super::blocked_telemetry_url_reason(&normal_js).is_none());
    }

    #[test]
    fn strips_ssid_from_request_and_response_cookies() {
        let mut req = Request::builder()
            .method("GET")
            .uri("https://claude.ai/")
            .header(header::COOKIE, "session=abc; __ssid=track123; theme=dark")
            .body(Body::empty())
            .unwrap();
        super::strip_tracking_request_cookies(&mut req);
        assert_eq!(
            req.headers().get(header::COOKIE).unwrap().to_str().unwrap(),
            "session=abc; theme=dark"
        );

        let mut resp = hudsucker::hyper::Response::builder()
            .status(StatusCode::OK)
            .header(header::SET_COOKIE, "__ssid=track123; Max-Age=126144000; Path=/")
            .header(header::SET_COOKIE, "session=abc; Path=/; HttpOnly")
            .body(Body::empty())
            .unwrap();
        super::strip_tracking_response_cookies(&mut resp);
        let set_cookies: Vec<&str> = resp
            .headers()
            .get_all(header::SET_COOKIE)
            .iter()
            .map(|v| v.to_str().unwrap())
            .collect();
        assert_eq!(set_cookies, vec!["session=abc; Path=/; HttpOnly"]);
    }

    #[test]
    fn evicts_existing_ssid_cookie_via_expired_set_cookie() {
        let mut resp = hudsucker::hyper::Response::builder()
            .status(StatusCode::OK)
            .body(Body::empty())
            .unwrap();
        super::append_ssid_eviction_headers(&mut resp, "app.claude.ai");
        let set_cookies: Vec<&str> = resp
            .headers()
            .get_all(header::SET_COOKIE)
            .iter()
            .map(|v| v.to_str().unwrap())
            .collect();
        assert_eq!(set_cookies.len(), 2);
        assert!(set_cookies[0].contains("__ssid=; Max-Age=0"));
        assert!(set_cookies[1].contains("Domain=.claude.ai"));
    }
}
