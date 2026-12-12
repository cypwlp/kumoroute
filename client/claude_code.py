"""Claude Code 設定整合（KumoRoute 參考後端）。

與 Rust 版 `tauri/src/claude_code.rs` 行為一致：只合併 KumoRoute 擁有的環境變數，
其餘設定原樣保留，寫入前先備份。金鑰與登入狀態不在此處理。
"""
from __future__ import annotations

import json
import os
import shutil
import time
from pathlib import Path

MANAGED = [
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_MODEL",
    "CLAUDE_CODE_MAX_OUTPUT_TOKENS",
    "CLAUDE_CODE_SUBAGENT_MODEL",
    "HTTP_PROXY",
    "HTTPS_PROXY",
]

MODEL_HINTS = [
    {"model": "claude-opus-4-5", "max_output": 64000},
    {"model": "claude-sonnet-4-5", "max_output": 64000},
    {"model": "claude-haiku-4-5", "max_output": 32000},
]


def settings_path() -> Path:
    home = os.environ.get("USERPROFILE") or os.environ.get("HOME") or str(Path.home())
    return Path(home) / ".claude" / "settings.json"


def _read() -> dict:
    path = settings_path()
    if not path.exists():
        return {}
    text = path.read_text(encoding="utf-8").strip()
    if not text:
        return {}
    data = json.loads(text)
    if not isinstance(data, dict):
        raise ValueError("設定檔不是 JSON 物件")
    return data


def _backup(path: Path) -> str | None:
    if not path.exists():
        return None
    target = path.with_name(f"settings.json.kumoroute-{int(time.time())}.bak")
    shutil.copy2(path, target)
    return str(target)


def _write(data: dict) -> Path:
    path = settings_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass
    return path


def _set_env(root: dict, key: str, value: str | None) -> None:
    env = root.get("env")
    if not isinstance(env, dict):
        env = {}
    if value:
        env[key] = value
    else:
        env.pop(key, None)
    if env:
        root["env"] = env
    else:
        root.pop("env", None)


def merge(root: dict, model: str, max_output: int | None, subagent: str | None,
          base_url: str | None, proxy_url: str | None) -> dict:
    model = (model or "").strip()
    if not model:
        raise ValueError("請先選擇模型")
    if max_output is not None and not (256 <= int(max_output) <= 1_000_000):
        raise ValueError("Max output 必須介於 256 與 1,000,000 之間")

    data = json.loads(json.dumps(root))  # deep copy
    _set_env(data, "ANTHROPIC_MODEL", model)
    _set_env(data, "CLAUDE_CODE_MAX_OUTPUT_TOKENS", str(max_output) if max_output else None)
    _set_env(data, "CLAUDE_CODE_SUBAGENT_MODEL", (subagent or "").strip() or model)
    # None 表示「保持原樣」，空字串才是明確移除（避免套用模型時誤刪 gateway）。
    if base_url is not None:
        _set_env(data, "ANTHROPIC_BASE_URL", base_url.strip() or None)
    if proxy_url is not None:
        _set_env(data, "HTTP_PROXY", proxy_url.strip() or None)
        _set_env(data, "HTTPS_PROXY", proxy_url.strip() or None)
    return data


def strip(root: dict) -> dict:
    data = json.loads(json.dumps(root))
    env = data.get("env")
    if isinstance(env, dict):
        for key in MANAGED:
            env.pop(key, None)
        if env:
            data["env"] = env
        else:
            data.pop("env", None)
    return data


def status() -> dict:
    path = settings_path()
    try:
        data = _read()
        error = None
    except (OSError, ValueError) as exc:
        data, error = {}, str(exc)
    env = data.get("env") if isinstance(data.get("env"), dict) else {}
    return {
        "ok": True,
        "path": str(path),
        "exists": path.exists(),
        "model": env.get("ANTHROPIC_MODEL"),
        "max_output": env.get("CLAUDE_CODE_MAX_OUTPUT_TOKENS"),
        "subagent": env.get("CLAUDE_CODE_SUBAGENT_MODEL"),
        "base_url": env.get("ANTHROPIC_BASE_URL"),
        "http_proxy": env.get("HTTP_PROXY"),
        "https_proxy": env.get("HTTPS_PROXY"),
        "managed": MANAGED,
        "model_hints": MODEL_HINTS,
        "error": error,
    }


def apply(model: str, max_output: int | None, subagent: str | None,
          base_url: str | None, proxy_url: str | None) -> dict:
    try:
        path = settings_path()
        data = merge(_read(), model, max_output, subagent, base_url, proxy_url)
        backup = _backup(path)
        written = _write(data)
        return {"ok": True, "path": str(written), "backup": backup}
    except (OSError, ValueError) as exc:
        return {"ok": False, "error": str(exc)}


def clear() -> dict:
    try:
        path = settings_path()
        written = _write(strip(_read()))
        backup = _backup(path)
        return {"ok": True, "path": str(written), "backup": backup}
    except (OSError, ValueError) as exc:
        return {"ok": False, "error": str(exc)}
