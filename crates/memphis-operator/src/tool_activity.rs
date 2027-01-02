//! Closed vocabulary for the live action strip. Never forward a command,
//! path, query, URL or the provider's proposed description to the terminal.
use crate::provider::ChatToolCall;

pub(crate) fn safe_tool_action_detail(call: &ChatToolCall) -> String {
    let arg = |key| call.arguments.get(key).and_then(|v| v.as_str());
    let mut command = arg("command").unwrap_or_default().split_whitespace();
    let first = command.next().unwrap_or_default();
    let description = match call.name.as_str() {
        "memphis_exec" => {
            let program = first.rsplit('/').next().unwrap_or_default();
            let sub = command.next().unwrap_or_default();
            return match (program, sub) {
                ("git", _) => git_action(sub),
                ("cargo", "build" | "check" | "clippy" | "fmt" | "test" | "run")
                | ("npm", "ci" | "install" | "test") => format!("{program} {sub}"),
                ("npm", "run") => match command.next() {
                    Some(script @ ("build" | "lint" | "test" | "typecheck")) => {
                        format!("npm run {script}")
                    }
                    _ => "npm run".into(),
                },
                ("rg" | "grep", _) => format!("{program} · szukanie tekstu"),
                ("find" | "ls", _) => format!("{program} · lista plików"),
                ("cat" | "head" | "tail", _) => format!("{program} · odczyt pliku"),
                (
                    "pwd" | "cargo" | "npm" | "curl" | "node" | "python" | "python3" | "systemctl"
                    | "journalctl" | "df",
                    _,
                ) => program.to_owned(),
                _ => "polecenie powłoki".into(),
            };
        }
        "memphis_git" => return git_action(arg("subcommand").unwrap_or(first)),
        "memphis_code_read" => {
            let kind = match arg("path").and_then(|path| path.rsplit_once('.')) {
                Some((_, "rs")) => "Rust",
                Some((_, "ts" | "tsx" | "mts")) => "TypeScript",
                Some((_, "js" | "jsx" | "mjs")) => "JavaScript",
                Some((_, "md")) => "Markdown",
                Some((_, "py")) => "Python",
                _ => "plik",
            };
            let line = |key| call.arguments.get(key).and_then(|v| v.as_u64());
            return match (line("startLine"), line("endLine")) {
                (Some(a), Some(b)) => format!("{kind} · wiersze {a}–{b}"),
                (Some(a), None) => format!("{kind} · od wiersza {a}"),
                (None, Some(b)) => format!("{kind} · do wiersza {b}"),
                _ => format!("odczyt · {kind}"),
            };
        }
        "memphis_test" => match arg("suite") {
            Some("ts") => "testy TypeScript",
            Some("rust") => "testy Rust",
            _ => "uruchomienie testów",
        },
        "memphis_cron_script" => match arg("action") {
            Some("list") => "lista skryptów",
            Some("add") => "dodawanie skryptu",
            Some("remove") => "usuwanie skryptu",
            Some("enable") => "włączanie skryptu",
            Some("disable") => "wyłączanie skryptu",
            _ => "harmonogram skryptów",
        },
        "memphis_grep" => "szukanie tekstu w plikach",
        "memphis_glob" => "szukanie plików po nazwie",
        "memphis_brave_search" => "wyszukiwanie w sieci",
        "memphis_web_fetch" => "pobieranie strony",
        "memphis_recall" => "szukanie w pamięci po znaczeniu",
        "memphis_search" => "szukanie w pamięci po tekście",
        "memphis_journal" => "zapis w dzienniku",
        "memphis_chain_verify" => "kontrola integralności",
        "memphis_chain_query" => "odczyt bloków",
        "memphis_health" => "kontrola stanu systemu",
        "memphis_soul_read" => "odczyt tożsamości",
        "memphis_soul_write" => "zapis tożsamości",
        "memphis_vault_list" => "lista wpisów sejfu",
        "memphis_case_query" => "szukanie spraw",
        "memphis_case_append" => "zapis sprawy",
        "memphis_self_modify" => "propozycja zmiany kodu",
        "memphis_classify" => "klasyfikacja tekstu",
        "memphis_decide" => "zapis decyzji",
        _ => "",
    };
    description.into()
}

fn git_action(subcommand: &str) -> String {
    match subcommand {
        "log" | "status" | "diff" | "show" | "branch" | "tag" | "blame" | "shortlog"
        | "describe" | "rev-parse" | "ls-files" | "fetch" | "add" | "commit" | "push" => {
            format!("git {subcommand}")
        }
        _ => "git".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_known_operations_and_line_numbers_reach_the_strip() {
        for (name, arguments, expected) in [
            (
                "memphis_exec",
                json!({"command":"/bin/git status --token SECRET"}),
                "git status",
            ),
            (
                "memphis_exec",
                json!({"command":"npm run SECRET"}),
                "npm run",
            ),
            (
                "memphis_exec",
                json!({"command":"SECRET git status"}),
                "polecenie powłoki",
            ),
            (
                "memphis_exec",
                json!({"command":"cargo test SECRET"}),
                "cargo test",
            ),
            (
                "memphis_git",
                json!({"subcommand":"diff","args":["SECRET"]}),
                "git diff",
            ),
            ("memphis_git", json!({"command":"log SECRET"}), "git log"),
            (
                "memphis_git",
                json!({"subcommand":"status\u{001b}[0mSECRET"}),
                "git",
            ),
            (
                "memphis_code_read",
                json!({"path":"/SECRET.rs","startLine":8,"endLine":16}),
                "Rust · wiersze 8–16",
            ),
            (
                "memphis_web_fetch",
                json!({"url":"https://SECRET.invalid"}),
                "pobieranie strony",
            ),
            ("unknown", json!({"description":"SECRET"}), ""),
        ] {
            let call = ChatToolCall {
                id: "fixture".into(),
                name: name.into(),
                arguments,
            };
            assert_eq!(safe_tool_action_detail(&call), expected);
        }
    }
}
