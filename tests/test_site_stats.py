import importlib.util
import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CONNECT_SRC = "connect-src 'self' https://kumoroute-stats-api.pages.dev https://*.workers.dev http://localhost:* http://127.0.0.1:*"


def load_configure_stats():
    spec = importlib.util.spec_from_file_location("configure_stats", ROOT / "scripts" / "configure_stats.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class SiteStatsTests(unittest.TestCase):
    def test_configure_stats_renders_safe_origin(self):
        cs = load_configure_stats()
        self.assertEqual(
            cs.render("https://kumoroute-stats.example.workers.dev/"),
            'window.KUMOROUTE_STATS_API = "https://kumoroute-stats.example.workers.dev";\n',
        )
        self.assertEqual(cs.render("http://localhost:8787"), 'window.KUMOROUTE_STATS_API = "http://localhost:8787";\n')
        self.assertEqual(cs.render(""), 'window.KUMOROUTE_STATS_API = "";\n')
        config_text = (ROOT / "site" / "stats-config.js").read_text(encoding="utf-8")
        self.assertTrue(config_text.startswith("window.KUMOROUTE_STATS_API = "))
        value = json.loads(config_text[len("window.KUMOROUTE_STATS_API = ") : -2])
        self.assertEqual(value, cs.normalize(value))
        with self.assertRaises(SystemExit):
            cs.render("http://example.com")
        with self.assertRaises(SystemExit):
            cs.render("https://user:pass@example.com")
        with self.assertRaises(SystemExit):
            cs.render("https://example.com/?debug=1")

    def test_site_pages_load_stats_and_allow_worker_origin_in_csp(self):
        for rel in ("site/index.html", "site/en/index.html", "site/zh-cn/index.html"):
            text = (ROOT / rel).read_text(encoding="utf-8")
            self.assertEqual(text.count('id="site-stats"'), 1, rel)
            self.assertIn("stats-config.js", text, rel)
            self.assertIn("stats.js?v=", text, rel)
            self.assertIn(CONNECT_SRC, text, rel)
        for rel in (
            "site/privacy.html",
            "site/terms.html",
            "site/feedback.html",
            "site/en/privacy.html",
            "site/en/terms.html",
            "site/en/feedback.html",
            "site/zh-cn/privacy.html",
            "site/zh-cn/terms.html",
            "site/zh-cn/feedback.html",
        ):
            text = (ROOT / rel).read_text(encoding="utf-8")
            self.assertIn("stats-config.js", text, rel)
            self.assertIn("stats.js", text, rel)
            self.assertIn(CONNECT_SRC, text, rel)
        headers = (ROOT / "site" / "_headers").read_text(encoding="utf-8")
        self.assertIn(CONNECT_SRC, headers)
        self.assertIn("/stats.js", headers)
        self.assertIn("/stats-config.js", headers)

    def test_inline_css_rewrites_connect_src(self):
        scripts = str(ROOT / "scripts")
        if scripts not in sys.path:
            sys.path.insert(0, scripts)
        import inline_css

        page = "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'\">"
        updated = inline_css.apply_csp(page, "'sha256-test'")
        self.assertIn("style-src 'self' 'sha256-test'", updated)
        self.assertIn(CONNECT_SRC, updated)

    def test_worker_config_and_deploy_workflows(self):
        toml = (ROOT / "stats-worker" / "wrangler.toml").read_text(encoding="utf-8")
        self.assertIn('binding = "STATS_DB"', toml)
        self.assertIn('database_name = "kumoroute-stats"', toml)
        self.assertIn("https://cypwlp.github.io", toml)
        self.assertIn("http://129.204.149.106", toml)
        self.assertIn("crons", toml)
        schema = (ROOT / "stats-worker" / "schema.sql").read_text(encoding="utf-8")
        for table in ("counters", "visitors", "online_sessions", "installs"):
            self.assertIn(f"CREATE TABLE IF NOT EXISTS {table}", schema)
        stats_workflow = (ROOT / ".github" / "workflows" / "deploy-stats.yml").read_text(encoding="utf-8")
        self.assertIn("CLOUDFLARE_API_TOKEN", stats_workflow)
        self.assertIn("STATS_D1_DATABASE_ID", stats_workflow)
        self.assertIn("schema.sql", stats_workflow)
        for name in ("deploy.yml", "deploy-cloudflare.yml"):
            workflow = (ROOT / ".github" / "workflows" / name).read_text(encoding="utf-8")
            self.assertIn("scripts/configure_stats.py", workflow, name)
            self.assertIn("STATS_API_URL", workflow, name)
        self.assertIn("pages deploy", stats_workflow)
        self.assertIn("kumoroute-stats-api", stats_workflow)

    def test_privacy_faq_and_llms_disclose_website_statistics(self):
        checks = {
            "site/privacy.html": ("官網統計", "Do Not Track", "Global Privacy Control", "2026-12-21"),
            "site/en/privacy.html": ("Website statistics", "Do Not Track", "Global Privacy Control", "2026-12-21"),
            "site/zh-cn/privacy.html": ("官网统计", "Do Not Track", "Global Privacy Control", "2026-12-21"),
        }
        for rel, needles in checks.items():
            text = (ROOT / rel).read_text(encoding="utf-8")
            for needle in needles:
                self.assertIn(needle, text, rel)
        for rel, needle in {
            "site/index.html": "官網僅統計匿名訪問",
            "site/en/index.html": "The website only counts anonymous visits",
            "site/zh-cn/index.html": "官网仅统计匿名访问",
            "site/llms.txt": "The download website counts aggregate visits",
        }.items():
            self.assertIn(needle, (ROOT / rel).read_text(encoding="utf-8"), rel)
        feedback = (ROOT / "scripts" / "gen_feedback_pages.py").read_text(encoding="utf-8")
        self.assertNotIn("本站不會上傳任何資料", feedback)
        self.assertNotIn("uploads nothing beyond", feedback)


if __name__ == "__main__":
    unittest.main()
