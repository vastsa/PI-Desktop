use anyhow::{ensure, Result};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};

const PREFIX: &str = r"\\.\pipe\pi-desktop-askpass-";

fn validate(pipe: &str, token: &str) -> Result<()> {
    let suffix = pipe.strip_prefix(PREFIX).unwrap_or_default();
    ensure!(
        suffix.len() == 32
            && token.len() == 64
            && suffix
                .bytes()
                .chain(token.bytes())
                .all(|byte| byte.is_ascii_hexdigit()),
        "invalid askpass endpoint"
    );
    Ok(())
}

async fn exchange(mut pipe: impl AsyncRead + AsyncWrite + Unpin, token: &str) -> Result<Vec<u8>> {
    pipe.write_all(token.as_bytes()).await?;
    let mut reply = Vec::new();
    BufReader::new(pipe.take(16_385))
        .read_until(b'\n', &mut reply)
        .await?;
    ensure!(
        reply.len() > 1 && reply.ends_with(b"\n"),
        "invalid askpass reply"
    );
    Ok(reply)
}

#[cfg(windows)]
pub(super) async fn run() -> Result<()> {
    use std::io::Write;
    use std::time::Duration;
    use tokio::net::windows::named_pipe::ClientOptions;

    ensure!(
        std::env::var_os("SSH_ASKPASS_PROMPT").is_none(),
        "not a password prompt"
    );
    let path = std::env::var("PI_DESKTOP_SSH_ASKPASS_PIPE")?;
    let token = std::env::var("PI_DESKTOP_SSH_ASKPASS_TOKEN")?;
    validate(&path, &token)?;
    let pipe = ClientOptions::new().open(path)?;
    let reply = tokio::time::timeout(Duration::from_secs(5), exchange(pipe, &token)).await??;
    std::io::stdout().lock().write_all(&reply)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_private_local_pipe_names_are_accepted() {
        let token = "f".repeat(64);
        let pipe = format!("{PREFIX}{}", "a".repeat(32));
        assert!(validate(&pipe, &token).is_ok());
        assert!(validate(&pipe.replace(r"\\.\", r"\\other\"), &token).is_err());
        assert!(validate(&format!("{PREFIX}{}", "/".repeat(32)), &token).is_err());
        assert!(validate(&pipe, "").is_err());
    }

    #[tokio::test]
    async fn authenticates_before_reading_one_complete_line() -> Result<()> {
        let token = "f".repeat(64);
        for reply in ["  密码  \n", "partial", "\n"] {
            let (client, mut server) = tokio::io::duplex(128);
            let serve = async {
                let mut proof = [0; 64];
                server.read_exact(&mut proof).await?;
                assert_eq!(proof.as_slice(), token.as_bytes());
                server.write_all(reply.as_bytes()).await?;
                server.shutdown().await
            };
            let (result, served) = tokio::join!(exchange(client, &token), serve);
            served?;
            if reply.ends_with('\n') && reply.len() > 1 {
                assert_eq!(result?, reply.as_bytes());
            } else {
                assert!(result.is_err());
            }
        }
        Ok(())
    }
}
