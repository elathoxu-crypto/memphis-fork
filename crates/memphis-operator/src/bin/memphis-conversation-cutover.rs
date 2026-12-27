//! Dedicated conversation-only entrypoint for a future enrolled versioned
//! launcher. No TUI slash commands, daemon, tools or schema migrations.
use std::io::{self, Read};
use std::process::ExitCode;
use memphis_operator::{conversation_cutover_health, conversation_cutover_recovery_review, conversation_cutover_acknowledge_unknown, OperatorRuntime};

fn run() -> Result<(), String> {
    let runtime=OperatorRuntime::from_env();
    let config=runtime.config();
    let args: Vec<_>=std::env::args().skip(1).collect();
    match args.as_slice() {
        [flag] if flag=="--activation-health" => {
            println!("{}",conversation_cutover_health(config).map_err(|error| error.to_string())?);
            Ok(())
        },
        [flag] if flag=="--recovery-review-fixture" => {
            let report=conversation_cutover_recovery_review(config).map_err(|error|error.to_string())?;
            println!("{}",serde_json::to_string(&report).map_err(|_|"unable to serialize fixture review")?);
            Ok(())
        },
        [flag,id,confirm] if flag=="--acknowledge-unknown-fixture" && confirm=="--confirm-effects-unknown" => {
            let report=conversation_cutover_acknowledge_unknown(config,id).map_err(|error|error.to_string())?;
            println!("{}",serde_json::to_string(&report).map_err(|_|"unable to serialize fixture acknowledgement")?);
            Ok(())
        },
        [flag,session] if flag=="--chat" => {
            if config.env("MEMPHIS_CODE_CUTOVER_MODE") != Some("no-ddl") {
                return Err("code-only entrypoint requires a verified no-DDL lease".into());
            }
            if session.is_empty() || session.len()>128 || !session.bytes().all(|ch| ch.is_ascii_alphanumeric() || matches!(ch,b'-'|b'_'|b'.')) {
                return Err("invalid session ID".into());
            }
            let mut input=String::new();
            io::stdin().take(1024*1024+1).read_to_string(&mut input).map_err(|_| "unable to read input")?;
            if input.len()>1024*1024 || input.trim().is_empty() { return Err("empty or oversized conversation input".into()); }
            let model=config.env("OLLAMA_MODEL").ok_or("missing configured local model")?;
            let reply=runtime.chat(Some(session),&input,Some("ollama"),Some(model)).map_err(|error|error.to_string())?;
            println!("{}",serde_json::to_string(&reply).map_err(|_|"unable to serialize conversation result")?);
            Ok(())
        },
        _ => Err("Usage: memphis-conversation-cutover --activation-health | --chat <session> (stdin) | --recovery-review-fixture | --acknowledge-unknown-fixture <id> --confirm-effects-unknown".into()),
    }
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => { eprintln!("{message}"); ExitCode::from(75) }
    }
}
