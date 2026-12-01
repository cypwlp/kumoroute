# Python 參考後端（`client/`）的定位

- 狀態：**已決議**
- 日期：2026-12-01
- 影響範圍：`client/`、`tests/test_backend_contract.py`、README

## 決策

`client/` 不再是「第二個正式客户端」，改定位為 **參考實作 + 後端契約測試的載體**：

1. **不隨發佈出貨**。`release.yml` 只用 `client/tools/fetch_core.py` 下載 mihomo 核心與 geodata，從未打包 `client/app.py` 或 `client/requirements.txt`。
2. **不再新增功能**。所有新功能只進 `tauri/`（Rust）。若某功能只為了讓 `client/app.py` 追上 Rust 而存在，直接不做。
3. **仍接受安全性與正確性修補**，以及維持契約測試可跑所需的最小維護。

## 背景與證據

| 事實 | 位置 |
| --- | --- |
| 正式客户端是 Rust / Tauri 2，UI 由兩者共用 | `README.md` 開頭、`tauri/tauri.conf.json` 的 `frontendDist` 指向 `../client/ui` |
| 發佈流程不打包 Python 客户端 | `.github/workflows/release.yml`（只有 `client/tools/fetch_core.py`） |
| Python 仍有 13 個測試在跑，其中契約測試同時驗兩個後端 | `tests/test_backend_contract.py`、`.github/workflows/smoke.yml` |
| `client/app.py` 3,080 行，維護成本不小 | `wc -l client/app.py` |

**問題**：目前是「半退役」狀態——沒有任何使用者拿到它，但每一次後端契約變動都可能要動它兩次。這種狀態比明確退役更貴。

## 規則

可以：
- 修 bug、修安全問題、修 deprecation 導致的啟動失敗。
- 為了讓 `tests/test_backend_contract.py` 繼續有意義而做的調整。
- 更新 `client/requirements.txt` 的安全性版本。

不可以：
- 為 `client/` 新增使用者可見的功能。
- 為了「保持兩邊一致」而把 Rust 的新功能回填到 Python。
- 在 `client/` 引入新依賴（除安全性修補）。

## 怎麼跑

```powershell
cd client
python -m pip install -r requirements.txt
python tools\fetch_core.py          # 依平台下載 mihomo 核心與 geodata
python app.py                        # pywebview 開啟共用 UI
```

契約與後端測試（不需要 GUI）：

```powershell
python -m unittest discover -s tests -p "test_*.py" -v
```

## 退役條件

下列任一成立時，整個 `client/` 可移除（同時刪除 `tests/test_backend_contract.py` 與 README 對應段落）：

1. Rust 端已有等價的契約測試（直接對 `tauri` 的命令層驗 payload/回應），且覆蓋率不低於現行 Python 版本。
2. 連續兩個版本沒有任何人執行 Python 後端（可從 CI 紀錄與 issue 判斷）。
3. 共用 UI 中出現只有 Tauri 才有的 API 呼叫，使 Python 模式無法啟動——此時「參考實作」已失去意義。

## 若要復活（需重新決議）

只有在「要把 UI 跑在沒有 Rust 建置環境的機器上」成為真實需求時才考慮，且應改寫為單一可維護的後端（例如全部改成呼叫同一份命令介面），而不是恢復成第三份實作。
