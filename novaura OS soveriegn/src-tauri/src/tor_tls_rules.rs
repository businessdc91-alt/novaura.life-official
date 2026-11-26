//! The TLS policy for Tor tabs. Websites are verified against Mozilla's roots
//! (`webpki-roots`) and nothing from the Windows store. For a `.onion` host the address itself
//! authenticates the server, so any certificate is accepted there, but the handshake signatures
//! are still checked. Tauri-free, so `pure-tests` can run it.
//!
//! Nothing here fetches: rustls never downloads missing intermediates, and the verifiers are
//! built without CRLs and ignore OCSP. Every config uses the `ring` provider explicitly, never
//! the process default.

use crate::tor_url_rules::is_onion;
use rustls::client::Resumption;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{CryptoProvider, WebPkiSupportedAlgorithms};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{CertificateError, ClientConfig, ConfigBuilder, DigitallySignedStruct, Error, RootCertStore, SignatureScheme, WantsVerifier};
use std::sync::{Arc, OnceLock};

/// Why a page's TLS handshake failed.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct TlsFailure {
    /// "untrusted" | "expired" | "wrong-name" | "other"
    pub kind: &'static str,
    /// rustls' own text.
    pub message: String,
}

/// Mozilla's root certificates, as shipped in `webpki-roots`.
pub fn mozilla_roots() -> RootCertStore {
    webpki_roots::TLS_SERVER_ROOTS.iter().cloned().collect()
}

/// Normal certificate verification against `roots`, with no revocation checking.
pub fn clearnet_config_with_roots(roots: RootCertStore) -> Arc<ClientConfig> {
    finish(versions().with_root_certificates(roots).with_no_client_auth())
}

/// The config for every clearnet https site: Mozilla's roots only.
pub fn clearnet_config() -> Arc<ClientConfig> {
    static CONFIG: OnceLock<Arc<ClientConfig>> = OnceLock::new();
    CONFIG.get_or_init(|| clearnet_config_with_roots(mozilla_roots())).clone()
}

/// The config for `.onion` sites: any certificate, handshake signatures still verified.
pub fn onion_config() -> Arc<ClientConfig> {
    static CONFIG: OnceLock<Arc<ClientConfig>> = OnceLock::new();
    CONFIG
        .get_or_init(|| {
            let builder = versions();
            let verifier = OnionCertVerifier { algorithms: builder.crypto_provider().signature_verification_algorithms };
            finish(builder.dangerous().with_custom_certificate_verifier(Arc::new(verifier)).with_no_client_auth())
        })
        .clone()
}

/// The config for an https connection to `host`.
pub fn config_for(host: &str) -> Arc<ClientConfig> {
    if is_onion(host) { onion_config() } else { clearnet_config() }
}

/// Sorts a failed handshake from `tokio_rustls` for the error page.
pub fn describe_tls_error(err: &std::io::Error) -> TlsFailure {
    let Some(tls) = err.get_ref().and_then(|inner| inner.downcast_ref::<Error>()) else {
        return TlsFailure { kind: "other", message: err.to_string() };
    };
    use CertificateError as C;
    let kind = match tls {
        Error::InvalidCertificate(C::UnknownIssuer) => "untrusted",
        Error::InvalidCertificate(C::Expired | C::ExpiredContext { .. } | C::NotValidYet | C::NotValidYetContext { .. }) => "expired",
        Error::InvalidCertificate(C::NotValidForName | C::NotValidForNameContext { .. }) => "wrong-name",
        _ => "other",
    };
    TlsFailure { kind, message: tls.to_string() }
}

fn versions() -> ConfigBuilder<ClientConfig, WantsVerifier> {
    let provider: Arc<CryptoProvider> = Arc::new(rustls::crypto::ring::default_provider());
    ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .expect("the ring provider supports TLS 1.2 and 1.3")
}

fn finish(mut config: ClientConfig) -> Arc<ClientConfig> {
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    // One config serves every tab. A resumed session would let a server link connections that
    // run on separate circuits, so sessions are never resumed (Tor Browser does the same).
    config.resumption = Resumption::disabled();
    Arc::new(config)
}

/// Tor has already proved that the connection reached the key the onion address names, so the
/// certificate adds nothing and any chain is accepted. That holds only for onion names, so any
/// other name is refused. The handshake signatures are still checked, so the session is with
/// whoever holds the certificate's key.
#[derive(Debug)]
struct OnionCertVerifier {
    algorithms: WebPkiSupportedAlgorithms,
}

impl ServerCertVerifier for OnionCertVerifier {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, Error> {
        match server_name {
            ServerName::DnsName(name) if is_onion(name.as_ref()) => Ok(ServerCertVerified::assertion()),
            _ => Err(Error::InvalidCertificate(CertificateError::ApplicationVerificationFailure)),
        }
    }

    fn verify_tls12_signature(&self, message: &[u8], cert: &CertificateDer<'_>, dss: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, Error> {
        rustls::crypto::verify_tls12_signature(message, cert, dss, &self.algorithms)
    }

    fn verify_tls13_signature(&self, message: &[u8], cert: &CertificateDer<'_>, dss: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, Error> {
        rustls::crypto::verify_tls13_signature(message, cert, dss, &self.algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algorithms.supported_schemes()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rcgen::{
        BasicConstraints, CertificateParams, CertifiedIssuer, DistinguishedName, DnType,
        ExtendedKeyUsagePurpose, IsCa, Issuer, KeyPair, KeyUsagePurpose,
    };
    use rustls::pki_types::{PrivateKeyDer, PrivatePkcs8KeyDer};
    use rustls::sign::{CertifiedKey, SingleCertAndKey};
    use rustls::{HandshakeKind, ServerConfig, SupportedProtocolVersion};
    use tokio::io::{AsyncReadExt, AsyncWriteExt, DuplexStream};
    use tokio_rustls::{TlsAcceptor, TlsConnector, client::TlsStream};

    const DDG: &str = "duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion";

    fn ring() -> Arc<rustls::crypto::CryptoProvider> {
        Arc::new(rustls::crypto::ring::default_provider())
    }

    fn named(cn: &str) -> DistinguishedName {
        let mut dn = DistinguishedName::new();
        dn.push(DnType::CommonName, cn);
        dn
    }

    fn authority(cn: &str, parent: Option<&Issuer<'_, KeyPair>>) -> CertifiedIssuer<'static, KeyPair> {
        let mut params = CertificateParams::default();
        params.distinguished_name = named(cn);
        params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        params.key_usages = vec![KeyUsagePurpose::KeyCertSign, KeyUsagePurpose::CrlSign];
        let key = KeyPair::generate().unwrap();
        match parent {
            Some(parent) => CertifiedIssuer::signed_by(params, key, parent).unwrap(),
            None => CertifiedIssuer::self_signed(params, key).unwrap(),
        }
    }

    fn pkcs8(key: &KeyPair) -> PrivateKeyDer<'static> {
        PrivatePkcs8KeyDer::from(key.serialize_der()).into()
    }

    fn leaf_params(name: &str) -> CertificateParams {
        let mut params = CertificateParams::new(vec![name.to_string()]).unwrap();
        params.distinguished_name = named(name);
        params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
        params
    }

    /// A server certificate for `name`, signed by `issuer`, or self-signed when there is none.
    fn leaf(name: &str, issuer: Option<&Issuer<'_, KeyPair>>) -> (CertificateDer<'static>, PrivateKeyDer<'static>) {
        issue(leaf_params(name), issuer)
    }

    fn issue(params: CertificateParams, issuer: Option<&Issuer<'_, KeyPair>>) -> (CertificateDer<'static>, PrivateKeyDer<'static>) {
        let key = KeyPair::generate().unwrap();
        let cert = match issuer {
            Some(issuer) => params.signed_by(&key, issuer).unwrap(),
            None => params.self_signed(&key).unwrap(),
        };
        (cert.der().clone(), pkcs8(&key))
    }

    fn roots_with(ca: &CertifiedIssuer<'_, KeyPair>) -> RootCertStore {
        let mut roots = RootCertStore::empty();
        roots.add(ca.der().clone()).unwrap();
        roots
    }

    fn server(versions: &[&'static SupportedProtocolVersion], key: CertifiedKey) -> Arc<ServerConfig> {
        let config = ServerConfig::builder_with_provider(ring())
            .with_protocol_versions(versions)
            .unwrap()
            .with_no_client_auth()
            .with_cert_resolver(Arc::new(SingleCertAndKey::from(key)));
        Arc::new(config)
    }

    /// Runs both ends of a TLS handshake over an in-memory pipe. There is no socket, so
    /// nothing can fetch. The server then sends "ok".
    async fn connect(cfg: Arc<rustls::ClientConfig>, server: Arc<ServerConfig>, name: &str) -> std::io::Result<TlsStream<DuplexStream>> {
        let (client_io, server_io) = tokio::io::duplex(64 * 1024);
        let name = ServerName::try_from(name.to_string()).unwrap();
        let serve = async move {
            let mut tls = TlsAcceptor::from(server).accept(server_io).await?;
            tls.write_all(b"ok").await?;
            tls.flush().await
        };
        let (client, _) = tokio::join!(TlsConnector::from(cfg).connect(name, client_io), serve);
        client
    }

    async fn handshake(cfg: Arc<rustls::ClientConfig>, server_chain: Vec<CertificateDer<'static>>, key: PrivateKeyDer<'static>, name: &str) -> Result<(), std::io::Error> {
        let key = CertifiedKey::from_der(server_chain, key, &ring()).unwrap();
        connect(cfg, server(rustls::DEFAULT_VERSIONS, key), name).await.map(|_| ())
    }

    #[tokio::test] async fn clearnet_rejects_incomplete_chain_without_fetching() {
        // CA → intermediate → leaf("shop.example"); the server sends the leaf only.
        let ca = authority("Test Root", None);
        let intermediate = authority("Test Intermediate", Some(&ca));
        let (leaf, key) = leaf("shop.example", Some(&intermediate));
        let err = handshake(clearnet_config_with_roots(roots_with(&ca)), vec![leaf], key, "shop.example").await.unwrap_err();
        assert_eq!(describe_tls_error(&err).kind, "untrusted", "{err}");
    }
    #[tokio::test] async fn clearnet_accepts_full_chain() {
        let ca = authority("Test Root", None);
        let intermediate = authority("Test Intermediate", Some(&ca));
        let (leaf, key) = leaf("shop.example", Some(&intermediate));
        handshake(clearnet_config_with_roots(roots_with(&ca)), vec![leaf, intermediate.der().clone()], key, "shop.example").await.unwrap();
    }
    #[tokio::test] async fn clearnet_rejects_self_signed() {
        let (cert, key) = leaf("shop.example", None);
        let err = handshake(clearnet_config(), vec![cert], key, "shop.example").await.unwrap_err();
        assert_eq!(describe_tls_error(&err).kind, "untrusted", "{err}");
    }
    #[tokio::test] async fn clearnet_reports_wrong_name() {
        let ca = authority("Test Root", None);
        let intermediate = authority("Test Intermediate", Some(&ca));
        let (leaf, key) = leaf("other.example", Some(&intermediate));
        let err = handshake(clearnet_config_with_roots(roots_with(&ca)), vec![leaf, intermediate.der().clone()], key, "shop.example").await.unwrap_err();
        let failure = describe_tls_error(&err);
        assert_eq!(failure.kind, "wrong-name", "{err}");
        assert_eq!(failure.message, err.get_ref().unwrap().to_string());
    }
    #[tokio::test] async fn clearnet_reports_expired() {
        let ca = authority("Test Root", None);
        let mut params = leaf_params("shop.example");
        (params.not_before, params.not_after) = (rcgen::date_time_ymd(2000, 1, 1), rcgen::date_time_ymd(2001, 1, 1));
        let (leaf, key) = issue(params, Some(&ca));
        let err = handshake(clearnet_config_with_roots(roots_with(&ca)), vec![leaf], key, "shop.example").await.unwrap_err();
        assert_eq!(describe_tls_error(&err).kind, "expired", "{err}");
    }
    #[tokio::test] async fn onion_accepts_self_signed() {
        let (cert, key) = leaf(DDG, None);
        handshake(onion_config(), vec![cert], key, DDG).await.unwrap();
    }
    #[tokio::test] async fn onion_still_checks_the_handshake_signature() {
        // The certificate is accepted, but the server signs with a key that isn't the certificate's.
        let (cert, _) = leaf(DDG, None);
        let other_key = ring().key_provider.load_private_key(pkcs8(&KeyPair::generate().unwrap())).unwrap();
        for version in [&rustls::version::TLS12, &rustls::version::TLS13] {
            let impostor = server(&[version], CertifiedKey::new(vec![cert.clone()], other_key.clone()));
            let err = connect(onion_config(), impostor, DDG).await.err().unwrap_or_else(|| panic!("{version:?} accepted a bad signature"));
            assert_eq!(describe_tls_error(&err).kind, "other", "{err}");
        }
    }
    #[tokio::test] async fn onion_config_refuses_names_that_are_not_onions() {
        let (cert, key) = leaf("shop.example", None);
        assert!(handshake(onion_config(), vec![cert], key, "shop.example").await.is_err());
    }
    #[tokio::test] async fn tls_sessions_are_never_resumed() {
        // A resumed session would link two tabs' connections to the same server.
        let ca = authority("Test Root", None);
        let (leaf_cert, leaf_key) = leaf("shop.example", Some(&ca));
        let (onion_cert, onion_key) = leaf(DDG, None);
        for (cfg, chain, key, name) in [
            (clearnet_config_with_roots(roots_with(&ca)), leaf_cert, leaf_key, "shop.example"),
            (onion_config(), onion_cert, onion_key, DDG),
        ] {
            let server = server(&[&rustls::version::TLS13], CertifiedKey::from_der(vec![chain], key, &ring()).unwrap());
            for _ in 0..2 {
                let mut tls = connect(cfg.clone(), server.clone(), name).await.unwrap();
                let mut ok = [0u8; 2];
                tls.read_exact(&mut ok).await.unwrap(); // also takes in the server's session tickets
                assert_eq!(tls.get_ref().1.handshake_kind(), Some(HandshakeKind::Full), "{name}");
            }
        }
    }
    #[test] fn clearnet_trusts_mozilla_roots_only() {
        assert_eq!(mozilla_roots().len(), webpki_roots::TLS_SERVER_ROOTS.len());
        assert!(mozilla_roots().len() > 100);
    }
    #[test] fn alpn_is_http1_only() {
        assert_eq!(clearnet_config().alpn_protocols, vec![b"http/1.1".to_vec()]);
        assert_eq!(onion_config().alpn_protocols, vec![b"http/1.1".to_vec()]);
    }
    #[test] fn config_for_picks_by_host() {
        assert!(Arc::ptr_eq(&config_for(DDG), &onion_config()));
        assert!(Arc::ptr_eq(&config_for("shop.example"), &clearnet_config()));
        for host in [&DDG.to_ascii_uppercase(), &format!("www.{DDG}")] { assert!(Arc::ptr_eq(&config_for(host), &onion_config()), "{host}"); }
        for host in ["onion", "shop.onion.example", "onion.example", "shoponion"] { assert!(Arc::ptr_eq(&config_for(host), &clearnet_config()), "{host}"); }
    }
}
