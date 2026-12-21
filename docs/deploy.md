# 部署與鏡像

下載站 `site/` 是純靜態檔案，同一份內容可同時發佈到多個主機。GitHub Pages 是主站，
其餘為備援；所有工作流在缺少 secrets 時會自動跳過，fork 不用改任何東西。

| 站點 | 觸發 | 需要的設定 | 備註 |
|---|---|---|---|
| GitHub Pages → https://cypwlp.github.io/kumoroute/ | push `main`（`site/**`） | 無（Settings → Pages → Source: GitHub Actions） | 主站，`<meta http-equiv>` 形式的 CSP |
| Cloudflare Pages | push `main`（`site/**`） | `CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`，選用 `CLOUDFLARE_PROJECT` | 真正的 HTTP 標頭（`site/_headers`），可自訂域名 |
| 騰訊雲裸 IP → http://129.204.149.106/ | 手動 | SSH 金鑰 | `bash packaging/deploy-tencent.sh`（只同步官網） |
| 騰訊雲下載鏡像 → http://129.204.149.106/downloads/ | 手動，每次發版後 | SSH 金鑰 | `bash packaging/sync_mirror.sh`（官網 + 安裝檔 + `release.json`） |
| Gitee → 僅程式碼鏡像 | push `main` / tag | `GITEE_SSH_KEY`、`GITEE_REPO`，選用 `GITEE_SSH_KNOWN_HOSTS` | **不含網站**（見下） |

## Gitee Pages 已停止服務

Gitee Pages（含 Pro）於 2024 年停止對外服務，現在無法再開通或續用，因此本專案
不再提供 gitee.io 站點。Gitee 只作為**原始碼鏡像**，讓大陸使用者能讀取程式碼與
Release 說明；下載與網站仍走 GitHub Pages／Cloudflare Pages／騰訊雲鏡像。

## Cloudflare Pages（建議的中國大陸友善備援）

1. Cloudflare Dashboard → Pages → Create → Connect to Git，選這個 repo。
2. Build command 留空，Build output directory 填 `site`，Framework preset 選 `None`。
3. 部署後在 Custom domains 綁 `kumoroute.cypilu.cloud`（免費、自動簽發憑證，不需要 ICP 備案）。
4. 想改由 Actions 部署（而非 Git 整合）時，建立 API Token（權限 `Pages:Edit`），
   把 `CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID` 加進 repo secrets；
   `.github/workflows/deploy-cloudflare.yml` 會自動接手，並套用 `site/_headers` 的
   快取與安全標頭（GitHub Pages 無法送出這些 response header）。

同一個 Pages 專案可綁多個自訂域名；若走 GitHub 整合方式，就不要同時啟用 Actions 部署，
避免兩邊互相覆蓋。

## 官網統計（Cloudflare Worker + D1）

官網的匿名訪問次數、最近在線人數、下載點擊與 GitHub 實際下載計數由 `stats-worker/` 提供，資料表與前端設定細節見 `stats-worker/README.md`。

1. 在 Cloudflare API Token 加入 **Workers Scripts:Edit**、**D1:Edit** 權限，設定 GitHub secrets `CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`。
2. push `stats-worker/` 後 `.github/workflows/deploy-stats.yml` 會自動建立／尋找 `kumoroute-stats` D1、執行 `schema.sql` 並部署 Worker；也可在 Actions 手動執行。
3. 把部署輸出或 Cloudflare Dashboard 的 `https://kumoroute-stats.<subdomain>.workers.dev` 設為 repo 變數 `STATS_API_URL`（只想用既有 D1 時另可設 `STATS_D1_DATABASE_ID`）。
4. 重新部署網站（push `site/**` 或手動 dispatch `Deploy site to GitHub Pages`），workflow 會呼叫 `python scripts/configure_stats.py "$STATS_API_URL"` 寫入 `site/stats-config.js`。未設定時前端統計保持關閉。
5. 如綁定自訂域名，把新 origin 加進 `stats-worker/wrangler.toml` 的 `ALLOWED_ORIGINS`，並更新 `scripts/inline_css.py` 的 `CONNECT_SRC` 後重跑 `python scripts/inline_css.py`。
6. 桌面 App 日後若要回報安裝／活躍數，可呼叫 `POST /api/install`（`installId` 需為 8–64 字元英數／`_`／`-` 的隨機識別碼，附 `version`、`platform`），無需再改 D1 schema；隱私政策需同步告知。

騰訊雲鏡像透過 `packaging/deploy-tencent.sh` 或 `packaging/sync_mirror.sh` 同步 `site/` 時會沿用當下工作目錄的 `site/stats-config.js`；若要在鏡像站也送統計，先在本機設定該檔或直接使用已配置的部署產物。

## Gitee 程式碼鏡像

1. 在 Gitee 建立空 repo（不要初始化 README）。
2. 該 repo → Settings → Deploy Keys → 新增一把金鑰並勾選 write 權限；
   私鑰存進 GitHub secret `GITEE_SSH_KEY`，主機指紋存進 `GITEE_SSH_KNOWN_HOSTS`
   （`ssh-keyscan gitee.com` 的輸出）。
3. 新增 repository variable `GITEE_REPO`，例如 `git@gitee.com:cypwlp/kumoroute.git`。
4. 之後每次 push `main` 或建立 `v*` tag，`.github/workflows/mirror-gitee.yml` 會同步
   所有分支與 tag（`git push --prune`，Gitee 上已刪除的分支也會被清掉）。

另一個做法是用 Gitee 的「倉庫鏡像管理」主動拉 GitHub，設定更少，但同步方向只能
GitHub → Gitee，且無法鏡像刪除。

## 騰訊雲裸 IP 鏡像

- 同步：`bash packaging/deploy-tencent.sh`（SSH 到 `ubuntu@129.204.149.106`，上傳 `site/` 到 `/var/www/kumoroute`）
- nginx 站點：`/etc/nginx/sites-available/kumoroute`；Let's Encrypt 憑證已配置，待域名可合規對外服務後啟用
- 只有 HTTP，適合當最後一道備援；不建議在此站直接提供大檔案下載


## 大陸下載／更新鏡像

`packaging/sync_mirror.sh` 會把 `site/` 與最新 Release 的五個安裝檔同步到騰訊雲 VM：

1. 官網直接 tar 上傳（與 GitHub Pages 同一份內容）。
2. 把 `packaging/mirror_fetch.sh` 上傳到 VM 並在背景執行；VM 透過代理下載Installation檔，
   再**用 GitHub 官方 `SHA256SUMS.txt` 逐檔驗證**，通過後才放進 `/var/www/kumoroute/downloads/`。
3. 產生 `release.json`（格式與 GitHub Releases API 相同），App 在 `api.github.com` 失敗時自動改讀它。
4. 完成後检查 `http://129.204.149.106/downloads/release.json` 與 `SHA256SUMS.txt` 皆為 200。

**只使用裸 IP**：`kumoroute.cypilu.cloud` / `.online` 的 GET 會被騰訊 DNSPod 的備案攔截頁接管
（HEAD 看起來正常，GET 會 302 到 `dnspod.qcloud.com/static/webblock.html`），所以 App 與官網
的下載連結都寫死 `129.204.149.106`。

此鏡像為 HTTP，安全性依靠 SHA256SUMS.txt 校驗；若要 HTTPS 需要 ICP 備案，或改用 Cloudflare Pages。

### 自動同步（已啟用）

VM 上已安裝 `/usr/local/bin/kumoroute-mirror-fetch.sh` 與 `kumoroute-mirror-check.sh`，
並有 crontab `0 */6 * * *`。檢查腳本會比對 GitHub `releases/latest` 與本機
`release.json` 的 `tag_name`，不同才重新下載（並再次做 SHA256 驗證），
日誌在 `~/kumoroute-mirror.log`。原始碼分別是 `packaging/mirror_fetch.sh` 與
`packaging/mirror_cron.sh`，修改後要重新上傳到 VM 才會生效。
