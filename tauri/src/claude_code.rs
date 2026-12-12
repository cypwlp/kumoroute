//! Claude Code integration: merge the environment keys Claude Code reads into
//! `~/.claude/settings.json`.
//!
//! Only the keys KumoRoute owns are touched (`env.ANTHROPIC_*`,
//! `env.CLAUDE_CODE_*`, `env.HTTP_PROXY`, `env.HTTPS_PROXY`); everything else in
//! the file is preserved, and every write keeps a timestamped backup first.

use std::fs;
use std::path::PathBuf;

use serde_json::{json, Map, Value};

/// Keys this module may add or remove. `clear()` never touches anything else.
const MANAGED: &[&str] = &[
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_MODEL",
    "CLAUDE_CODE_MAX_OUTPUT_TOKENS",
    "CLAUDE_CODE_SUBAGENT_MODEL",
    "HTTP_PROXY",
    "HTTPS_PROXY",
];

/// Documented maximum output tokens for the models we know about. They are only
/// used to pre-fill the form; the field stays editable because limits change
/// between model releases.
pub const MODEL_HINTS: &[(&str, u32)] = &[
    ("claude-opus-4-5", 64000),
    ("claude-sonnet-4-5", 64000),
    ("claude-haiku-4-5", 32000),
];

pub fn settings_path() -> Option<PathBuf> {
    let home = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME"))?;
    Some(PathBuf::from(home).join(".claude").join("settings.json"))
}

fn read_settings() -> Result<Value, String> {
    let Some(path) = settings_path() else {
        return Err("找不到使用者家目錄".to_string());
    };
    if !path.exists() {
        return Ok(json!({}));
    }
    let text = fs::read_to_string(&path).map_err(|error| format!("讀取設定失敗：{error}"))?;
    if text.trim().is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_str(&text).map_err(|error| format!("設定檔不是合法 JSON：{error}"))
}

fn backup(path: &PathBuf) -> Result<Option<PathBuf>, String> {
    if !path.exists() {
        return Ok(None);
    }
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0);
    let target = path.with_file_name(format!("settings.json.kumoroute-{stamp}.bak"));
    fs::copy(path, &target).map_err(|error| format!("備份失敗：{error}"))?;
    Ok(Some(target))
}

fn write_settings(value: &Value) -> Result<PathBuf, String> {
    let path = settings_path().ok_or_else(|| "找不到使用者家目錄".to_string())?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("建立目錄失敗：{error}"))?;
    }
    let text = serde_json::to_string_pretty(value).map_err(|error| error.to_string())?;
    fs::write(&path, text + "\n").map_err(|error| format!("寫入設定失敗：{error}"))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
    }

    Ok(path)
}

fn env_object(root: &mut Value) -> Map<String, Value> {
    if !root.is_object() {
        *root = json!({});
    }
    let object = root.as_object_mut().expect("just ensured object");
    let env = object.entry("env").or_insert_with(|| json!({}));
    if !env.is_object() {
        *env = json!({});
    }
    env.as_object_mut().expect("just ensured object").clone()
}

fn set_env(root: &mut Value, key: &str, value: Option<&str>) {
    let mut env = env_object(root);
    match value {
        Some(text) if !text.is_empty() => {
            env.insert(key.to_string(), Value::String(text.to_string()));
        }
        _ => {
            env.remove(key);
        }
    }
    root["env"] = Value::Object(env);
}

/// Applies the managed keys. `proxy_url` is only written when `use_proxy` is set.
pub fn merge_settings(
    mut root: Value,
    model: &str,
    max_output: Option<u32>,
    subagent: Option<&str>,
    base_url: Option<&str>,
    proxy_url: Option<&str>,
) -> Result<Value, String> {
    let model = model.trim();
    if model.is_empty() {
        return Err("請先選擇模型".to_string());
    }

    if let Some(tokens) = max_output {
        if !(256..=1_000_000).contains(&tokens) {
            return Err("Max output 必須介於 256 與 1,000,000 之間".to_string());
        }
    }

    set_env(&mut root, "ANTHROPIC_MODEL", Some(model));
    set_env(
        &mut root,
        "CLAUDE_CODE_MAX_OUTPUT_TOKENS",
        max_output.map(|tokens| tokens.to_string()).as_deref(),
    );

    // Subagents follow the main model unless a separate one is given.
    let subagent = subagent.map(str::trim).filter(|value| !value.is_empty());
    set_env(
        &mut root,
        "CLAUDE_CODE_SUBAGENT_MODEL",
        Some(subagent.unwrap_or(model)),
    );

    // None means "leave whatever is there" — applying a model must not silently
    // delete the user's gateway. Some("") is the explicit removal.
    if let Some(value) = base_url {
        let trimmed = value.trim();
        set_env(
            &mut root,
            "ANTHROPIC_BASE_URL",
            Some(trimmed).filter(|text| !text.is_empty()),
        );
    }

    if let Some(value) = proxy_url {
        let trimmed = value.trim();
        let proxy = Some(trimmed).filter(|text| !text.is_empty());
        set_env(&mut root, "HTTP_PROXY", proxy);
        set_env(&mut root, "HTTPS_PROXY", proxy);
    }

    Ok(root)
}

/// Removes only the keys KumoRoute added, leaving the rest of the file intact.
pub fn strip_managed(mut root: Value) -> Value {
    if let Some(env) = root.get_mut("env").and_then(Value::as_object_mut) {
        for key in MANAGED {
            env.remove(*key);
        }
        if env.is_empty() {
            if let Some(object) = root.as_object_mut() {
                object.remove("env");
            }
        }
    }
    root
}

pub fn status() -> Value {
    let path = settings_path();
    let exists = path.as_ref().map(|candidate| candidate.exists()).unwrap_or(false);
    let path_label = path
        .as_ref()
        .map(|candidate| candidate.to_string_lossy().into_owned())
        .unwrap_or_default();
    let value = read_settings().unwrap_or_else(|_| json!({}));
    let env = value
        .get("env")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();

    let pick = |key: &str| env.get(key).cloned().unwrap_or(Value::Null);

    json!({
        "ok": true,
        "path": path_label,
        "exists": exists,
        "model": pick("ANTHROPIC_MODEL"),
        "max_output": pick("CLAUDE_CODE_MAX_OUTPUT_TOKENS"),
        "subagent": pick("CLAUDE_CODE_SUBAGENT_MODEL"),
        "base_url": pick("ANTHROPIC_BASE_URL"),
        "http_proxy": pick("HTTP_PROXY"),
        "https_proxy": pick("HTTPS_PROXY"),
        "managed": MANAGED,
        "model_hints": MODEL_HINTS
            .iter()
            .map(|(name, tokens)| json!({ "model": name, "max_output": tokens }))
            .collect::<Vec<_>>(),
    })
}

pub fn apply(
    model: &str,
    max_output: Option<u32>,
    subagent: Option<&str>,
    base_url: Option<&str>,
    proxy_url: Option<&str>,
) -> Result<Value, String> {
    let root = read_settings()?;
    let merged = merge_settings(root, model, max_output, subagent, base_url, proxy_url)?;
    let path = settings_path().ok_or_else(|| "找不到使用者家目錄".to_string())?;
    let backup = backup(&path)?;
    let written = write_settings(&merged)?;
    Ok(json!({
        "ok": true,
        "path": written.to_string_lossy(),
        "backup": backup.map(|p| p.to_string_lossy().into_owned()),
    }))
}

pub fn clear() -> Result<Value, String> {
    let root = read_settings()?;
    let stripped = strip_managed(root);
    let path = settings_path().ok_or_else(|| "找不到使用者家目錄".to_string())?;
    let backup = backup(&path)?;
    let written = write_settings(&stripped)?;
    Ok(json!({
        "ok": true,
        "path": written.to_string_lossy(),
        "backup": backup.map(|p| p.to_string_lossy().into_owned()),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merge_preserves_unmanaged_keys_and_sets_env_as_strings() {
        let existing = json!({
            "model": "keep-me",
            "env": { "EXISTING": "1", "HTTP_PROXY": "http://old:1" },
            "permissions": { "allow": ["Bash"] }
        });

        let merged = merge_settings(
            existing,
            "claude-sonnet-4-5",
            Some(64000),
            None,
            Some("https://gateway.example/anthropic"),
            Some("http://127.0.0.1:7890"),
        )
        .unwrap();

        assert_eq!(merged["model"], "keep-me");
        assert_eq!(merged["permissions"]["allow"][0], "Bash");
        assert_eq!(merged["env"]["EXISTING"], "1");
        assert_eq!(merged["env"]["ANTHROPIC_MODEL"], "claude-sonnet-4-5");
        assert_eq!(merged["env"]["CLAUDE_CODE_MAX_OUTPUT_TOKENS"], "64000");
        // Subagents inherit the main model by default.
        assert_eq!(merged["env"]["CLAUDE_CODE_SUBAGENT_MODEL"], "claude-sonnet-4-5");
        assert_eq!(merged["env"]["ANTHROPIC_BASE_URL"], "https://gateway.example/anthropic");
        assert_eq!(merged["env"]["HTTP_PROXY"], "http://127.0.0.1:7890");
        assert_eq!(merged["env"]["HTTPS_PROXY"], "http://127.0.0.1:7890");
    }

    #[test]
    fn merge_allows_a_separate_subagent_model() {
        let merged = merge_settings(
            json!({}),
            "claude-opus-4-5",
            None,
            Some("claude-haiku-4-5"),
            None,
            None,
        )
        .unwrap();

        assert_eq!(merged["env"]["CLAUDE_CODE_SUBAGENT_MODEL"], "claude-haiku-4-5");
        assert!(merged["env"].get("CLAUDE_CODE_MAX_OUTPUT_TOKENS").is_none());
        assert!(merged["env"].get("HTTP_PROXY").is_none());
    }

    #[test]
    fn merge_rejects_empty_models_and_absurd_limits() {
        assert!(merge_settings(json!({}), "  ", None, None, None, None).is_err());
        assert!(merge_settings(json!({}), "m", Some(1), None, None, None).is_err());
        assert!(merge_settings(json!({}), "m", Some(2_000_000), None, None, None).is_err());
    }

    #[test]
    fn strip_only_removes_managed_keys() {
        let existing = json!({
            "env": {
                "ANTHROPIC_MODEL": "m",
                "CLAUDE_CODE_MAX_OUTPUT_TOKENS": "1",
                "CLAUDE_CODE_SUBAGENT_MODEL": "m",
                "ANTHROPIC_BASE_URL": "u",
                "HTTP_PROXY": "p",
                "HTTPS_PROXY": "p",
                "KEEP": "yes"
            },
            "other": 1
        });

        let stripped = strip_managed(existing);
        assert_eq!(stripped["env"]["KEEP"], "yes");
        assert!(stripped["env"].get("ANTHROPIC_MODEL").is_none());
        assert_eq!(stripped["other"], 1);

        let emptied = strip_managed(json!({ "env": { "ANTHROPIC_MODEL": "m" } }));
        assert!(emptied.get("env").is_none());
    }

    #[test]
    fn clearing_proxy_urls_removes_them() {
        let existing = json!({ "env": { "HTTP_PROXY": "http://old:1", "ANTHROPIC_BASE_URL": "https://gw" } });

        // None leaves the file alone ...
        let untouched = merge_settings(existing.clone(), "m", None, None, None, None).unwrap();
        assert_eq!(untouched["env"]["HTTP_PROXY"], "http://old:1");
        assert_eq!(untouched["env"]["ANTHROPIC_BASE_URL"], "https://gw");

        // ... Some("") removes the keys on purpose.
        let cleared = merge_settings(existing, "m", None, None, Some(""), Some("")).unwrap();
        assert!(cleared["env"].get("HTTP_PROXY").is_none());
        assert!(cleared["env"].get("ANTHROPIC_BASE_URL").is_none());
    }
}
