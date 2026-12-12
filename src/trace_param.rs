//! The `?trace_id=` entry point (#101, the gateway half of tacplus-dev/tacplus#265).
//!
//! A REST or W2S request over HTTP may name a trace in the reserved query
//! parameter `trace_id`. The value is a **trace token**, a kernel-signed
//! capability (kernel#113: `aud` = `trace`, the trace id in its `trace_id`
//! claim, its scope and requester, `exp` at most an hour after `iat`), never
//! the bare id: possession of the token is what attaches a request to the
//! trace. The gateway verifies it against the kernel JWKS with the generated
//! chassis's `verify_trace_token` (`GatewayAuth::trace_of`) and sets the trace
//! id inside it into
//! the request's field 200 before routing; field 200 carries only the id on
//! every hop from there.
//!
//! - A value that is not a trace token at all (or the parameter given twice)
//!   is refused, `400` / `INVALID_ARGUMENT`, naming `trace_id` and never
//!   echoing it.
//! - A token that does not verify (another key, expired, another audience) is
//!   dropped silently: the request goes on untraced.
//! - A malformed body trace id on a Mint request is refused with the generated
//!   field validation reason, even when the caller supplies no trace token.
//! - A body whose field 200 already names another trace is refused,
//!   `400` / `INVALID_ARGUMENT`: one trace per request, never a guess.
//!
//! The parameter is taken off every request's URI at the edge (`strip`),
//! before anything routes, forwards (the IdP and blob proxies) or logs it,
//! and every response carries `Referrer-Policy: no-referrer`, so a page
//! opened with `?trace_id=` does not hand it on to the next site.

use axum::extract::Request;
use axum::middleware::Next;
use axum::response::Response;
use gateway_model::types::sys::trace::trace::TraceRequest;
use http::header::REFERRER_POLICY;
use http::uri::PathAndQuery;
use http::{HeaderValue, Uri};

use crate::proxy_grpc::TraceProbe;

/// The reserved query parameter (tacplus fails generation for an rpc of its
/// own that binds the name).
pub const PARAM: &str = "trace_id";
/// A trace token is a few hundred bytes; the generated verifier's cap
/// (tacplus#265) is the shape filter's too.
const MAX_TOKEN_BYTES: usize = gateway_token::trace_token::TRACE_TOKEN_MAX_BYTES;

/// What a request's `?trace_id=` held, once the edge took it off the URI.
/// Absent from a request that had none.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TraceParam {
    /// One value shaped like a trace token, still to be verified.
    Token(String),
    /// Empty, not shaped like a token, or given more than once.
    Malformed,
}

/// The refusal of a malformed `?trace_id=`: its value is never repeated.
pub const MALFORMED: &str = "trace_id: not a trace token";
/// The refusal of a body naming another trace than the query parameter's.
pub const MISMATCH: &str =
    "trace_id: the query parameter and the request's trace_id name different traces";

/// Edge middleware: takes `trace_id` off the request's URI, before anything
/// routes, forwards or logs it, and hands what it held to the REST leg as a
/// `TraceParam` extension; marks every response `Referrer-Policy: no-referrer`.
pub async fn strip(mut req: Request, next: Next) -> Response {
    if let Some((uri, param)) = split_uri(req.uri()) {
        *req.uri_mut() = uri;
        req.extensions_mut().insert(param);
    }
    let mut response = next.run(req).await;
    response
        .headers_mut()
        .insert(REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    response
}

/// `uri` without `trace_id`, and what it held; `None` when it has none.
fn split_uri(uri: &Uri) -> Option<(Uri, TraceParam)> {
    let (rest, param) = split_query(uri.query()?);
    let param = param?;
    let path_and_query = match rest {
        Some(rest) => format!("{}?{}", uri.path(), rest),
        None => uri.path().to_string(),
    };
    let mut parts = uri.clone().into_parts();
    // The path came off a valid URI, and the rest of its query is a subset of
    // its pairs, so this parses; if it ever did not, the path alone goes on:
    // never the token.
    parts.path_and_query = Some(
        PathAndQuery::try_from(path_and_query)
            .unwrap_or_else(|_| PathAndQuery::try_from(uri.path()).expect("a URI's own path")),
    );
    Some((Uri::from_parts(parts).unwrap_or_else(|_| Uri::from_static("/")), param))
}

/// A query split into its other pairs (in order, as sent) and its
/// `trace_id`. A key is compared percent-decoded, so `trace%5Fid` is the
/// parameter too and is not left behind.
fn split_query(query: &str) -> (Option<String>, Option<TraceParam>) {
    let mut rest = Vec::new();
    let mut values = Vec::new();
    for pair in query.split('&') {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        if crate::rest_translation::percent_decode(key) == PARAM {
            values.push(crate::rest_translation::percent_decode(value));
        } else if !pair.is_empty() {
            rest.push(pair);
        }
    }
    let param = match values.as_slice() {
        [] => None,
        [token] if is_token_shaped(token) => Some(TraceParam::Token(token.clone())),
        _ => Some(TraceParam::Malformed),
    };
    let rest = (!rest.is_empty()).then(|| rest.join("&"));
    (rest, param)
}

/// A compact JWS of a trace token's size: three non-empty base64url segments.
/// The cheap first filter; the signature is what makes it a trace token.
fn is_token_shaped(value: &str) -> bool {
    value.len() <= MAX_TOKEN_BYTES
        && value.split('.').count() == 3
        && value
            .split('.')
            .all(|segment| !segment.is_empty() && segment.bytes().all(is_base64url))
}

fn is_base64url(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'-' || b == b'_'
}

/// A request message on `trace`: its field 200 set to the trace id when it
/// is empty, unchanged when it already names that trace, refused
/// (`INVALID_ARGUMENT`, `MISMATCH`) when it names another. `None` (no
/// verified token) leaves it as it is. Field 200 is appended, as protobuf's
/// last value wins, so the rest of the message goes on byte for byte.
pub fn attach(message: Vec<u8>, trace: Option<&str>) -> Result<Vec<u8>, tonic::Status> {
    let Some(trace) = trace else {
        return Ok(message);
    };
    // A message whose field 200 is not the injected string (its author's own
    // field at that number) is left as it is: there is no trace_id to set.
    let Ok(probe) = <TraceProbe as prost::Message>::decode(message.as_slice()) else {
        return Ok(message);
    };
    if !probe.trace_id.is_empty() {
        return if probe.trace_id == trace {
            Ok(message)
        } else {
            Err(tonic::Status::invalid_argument(MISMATCH))
        };
    }
    let mut traced = message;
    traced.extend(prost::Message::encode_to_vec(&TraceProbe {
        trace_id: trace.to_string(),
    }));
    Ok(traced)
}

/// `attach` for a request the gateway decodes itself (the Mint fronts): its
/// `trace_id` field.
pub fn attach_field(field: &mut String, trace: Option<&str>) -> Result<(), tonic::Status> {
    TraceRequest {
        trace_id: field.clone(),
        ..Default::default()
    }
    .validate()
    .map_err(tonic::Status::invalid_argument)?;

    match trace {
        None => Ok(()),
        Some(trace) if field.is_empty() => {
            *field = trace.to_string();
            Ok(())
        }
        Some(trace) if field == trace => Ok(()),
        Some(_) => Err(tonic::Status::invalid_argument(MISMATCH)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOKEN: &str = "aGVhZGVy.cGF5bG9hZA.c2lnbmF0dXJl";
    const TRACE: &str = "Jp7xiQADgGIzqqKs6SJV9g";

    fn split(uri: &str) -> Option<(String, TraceParam)> {
        split_uri(&uri.parse().expect("uri")).map(|(uri, param)| (uri.to_string(), param))
    }

    #[test]
    fn the_parameter_comes_off_the_uri_and_everything_else_stays() {
        assert_eq!(
            split(&format!("/svc/Method?a=1&trace_id={TOKEN}&b=two")),
            Some(("/svc/Method?a=1&b=two".to_string(), TraceParam::Token(TOKEN.to_string())))
        );
        assert_eq!(
            split(&format!("/?trace_id={TOKEN}")),
            Some(("/".to_string(), TraceParam::Token(TOKEN.to_string())))
        );
        assert_eq!(
            split(&format!("https://gw.example/x?trace%5Fid={TOKEN}")).map(|(uri, _)| uri),
            Some("https://gw.example/x".to_string()),
            "a percent-encoded key is the parameter too"
        );
        assert_eq!(split("/svc/Method?a=1"), None, "a URI without it is left alone");
        assert_eq!(split("/svc/Method"), None);
    }

    #[test]
    fn a_value_that_is_not_one_token_is_malformed() {
        for query in [
            "trace_id=".to_string(),
            "trace_id".to_string(),
            format!("trace_id={TRACE}"),
            "trace_id=a.b".to_string(),
            "trace_id=a..c".to_string(),
            "trace_id=a.b.c%20d".to_string(),
            format!("trace_id={}", "a".repeat(MAX_TOKEN_BYTES)),
            format!("trace_id={TOKEN}&trace_id={TOKEN}"),
        ] {
            let (uri, param) = split(&format!("/svc/Method?{query}")).expect("present");
            assert_eq!(param, TraceParam::Malformed, "{query}");
            assert_eq!(uri, "/svc/Method", "{query} is taken off the URI all the same");
        }
    }

    fn field_200(message: &[u8]) -> String {
        <TraceProbe as prost::Message>::decode(message).expect("decodes").trace_id
    }

    #[test]
    fn attach_sets_an_empty_field_200_and_refuses_another_trace() {
        // An unrelated field 1 ("x"), as a message's own content.
        let untraced = vec![0x0a, 0x01, b'x'];
        let traced = attach(untraced.clone(), Some(TRACE)).expect("attached");
        assert_eq!(field_200(&traced), TRACE);
        assert_eq!(&traced[..3], &untraced[..], "the message's own bytes go on unchanged");

        assert_eq!(attach(untraced.clone(), None).expect("no trace"), untraced);
        assert_eq!(attach(traced.clone(), Some(TRACE)).expect("the same trace"), traced);

        let other = attach(untraced, Some("nO0bQFINYxpW6itbcBpIaw")).expect("attached");
        let refused = attach(other, Some(TRACE)).expect_err("another trace is refused");
        assert_eq!(refused.code(), tonic::Code::InvalidArgument);
        assert!(refused.message().starts_with("trace_id:"));
        assert!(!refused.message().contains(TRACE), "never echoed");
    }

    #[test]
    fn attach_field_follows_the_same_rule() {
        let mut empty = String::new();
        attach_field(&mut empty, Some(TRACE)).expect("set");
        assert_eq!(empty, TRACE);
        attach_field(&mut empty, Some(TRACE)).expect("the same trace");
        let refused = attach_field(&mut empty, Some("nO0bQFINYxpW6itbcBpIaw")).expect_err("another");
        assert_eq!(refused.code(), tonic::Code::InvalidArgument);
        let mut untouched = String::new();
        attach_field(&mut untouched, None).expect("no trace");
        assert!(untouched.is_empty());
    }

    #[test]
    fn attach_field_refuses_a_malformed_body_with_or_without_a_token() {
        for trace in [None, Some(TRACE)] {
            let mut field = "AAAAAAAAAAAAAAAAAAAAAA".to_string();
            let refused = attach_field(&mut field, trace).expect_err("low entropy");
            assert_eq!(refused.code(), tonic::Code::InvalidArgument);
            assert_eq!(refused.message(), "field trace_id: low entropy");
        }
    }

    #[test]
    fn attach_field_preserves_an_empty_or_valid_body_trace_id_without_a_token() {
        for value in ["", TRACE] {
            let mut field = value.to_string();
            attach_field(&mut field, None).expect("valid without a token");
            assert_eq!(field, value);
        }
    }
}
