use serde::Serialize;
use serde_json::{json, Value};
use tokio::sync::mpsc;

use super::{JsonRpcError, JsonRpcResponse};

fn encode_response(response: &impl Serialize, id: &Value) -> String {
    match serde_json::to_string(response) {
        Ok(mut line) => {
            line.push('\n');
            line
        }
        Err(_) => {
            tracing::warn!("Host RPC response could not be serialized");
            let fallback = JsonRpcResponse {
                jsonrpc: "2.0",
                id: id.clone(),
                result: None,
                error: Some(JsonRpcError {
                    code: 1000,
                    message: "Host response could not be serialized".into(),
                    data: Some(json!({ "errorCode": "INTERNAL", "scope": "host-response" })),
                }),
            };
            let mut line = serde_json::to_string(&fallback).unwrap_or_else(|_| {
                r#"{"jsonrpc":"2.0","id":null,"error":{"code":1000,"message":"Host response could not be serialized","data":{"errorCode":"INTERNAL","scope":"host-response"}}}"#.into()
            });
            line.push('\n');
            line
        }
    }
}

pub(super) fn send_response(tx: &mpsc::UnboundedSender<String>, response: JsonRpcResponse) {
    let _ = tx.send(encode_response(&response, &response.id));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serialization_failure_returns_a_small_correlated_internal_error() {
        struct BrokenResponse;
        impl Serialize for BrokenResponse {
            fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                use serde::ser::{Error, SerializeSeq};
                let mut partial = serializer.serialize_seq(None)?;
                partial.serialize_element("sensitive content")?;
                Err(S::Error::custom("sensitive cause"))
            }
        }
        let id = json!("request-c");
        let wire = encode_response(&BrokenResponse, &id);
        assert!(wire.ends_with('\n'));
        assert!(!wire.contains("sensitive"));
        let parsed: Value = serde_json::from_str(&wire).unwrap();
        assert_eq!(parsed["id"], id);
        assert_eq!(parsed["error"]["code"], 1000);
        assert_eq!(parsed["error"]["data"]["errorCode"], "INTERNAL");
        assert_eq!(parsed["error"]["data"]["scope"], "host-response");
    }
}
