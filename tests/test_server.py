import copy
import http.client
import json
import os
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import server
from sheets import ImportFailure


TASK = {"id": "test", "title": "ДЗ", "category": "study", "minutes": 120,
        "priority": "high", "status": "todo", "deadline": "2026-11-25T20:59:00Z", "source": "sheets"}
IMPORTED = {"tasks": [TASK], "lectures": [], "syncedAt": "2026-11-24T00:00:00Z", "sourceUrl": server.DEFAULT_SHEET_URL, "report": {"warnings": []}, "tabs": []}


class StoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.store = server.Store(self.root / "state.sqlite3", self.root)

    def tearDown(self):
        self.tmp.cleanup()

    def test_round_trip_and_revision_conflict(self):
        state = self.store.read()
        state["tasks"] = [TASK]
        saved = self.store.write(state, 0)
        self.assertEqual(saved["revision"], 1)
        self.assertEqual(self.store.read()["tasks"][0]["title"], "ДЗ")
        with self.assertRaises(server.StateConflict):
            self.store.write(state, 0)

    def test_failed_sync_preserves_state(self):
        before = self.store.read()
        def fail(_):
            raise ImportFailure("Недоступно")
        with self.assertRaises(ImportFailure):
            self.store.sync(importer=fail)
        self.assertEqual(self.store.read(), before)

    def test_sync_deduplicates_and_preserves_completion_and_estimate(self):
        first = self.store.sync(importer=lambda _: IMPORTED)["state"]
        first["tasks"][0].update(status="done", minutes=200, title="Моё уточнение")
        self.store.write(first, first["revision"])
        updated = copy.deepcopy(IMPORTED)
        updated["tasks"][0]["deadline"] = "2026-11-26T20:59:00Z"
        result = self.store.sync(importer=lambda _: updated)["state"]
        self.assertEqual(len(result["tasks"]), 1)
        self.assertEqual(result["tasks"][0]["status"], "done")
        self.assertEqual(result["tasks"][0]["minutes"], 200)
        self.assertEqual(result["tasks"][0]["title"], "Моё уточнение")
        self.assertEqual(result["tasks"][0]["deadline"], "2026-11-26T20:59:00Z")

    def test_invalid_values_do_not_replace_good_data(self):
        before = self.store.read()
        for mutation in [
            {"tasks": [{**TASK, "minutes": -2}]},
            {"tasks": [{**TASK, "deadline": "2026-11-25T23:59:00"}]},
            {"tasks": [TASK, TASK]},
            {"settings": {"timezone": "made/up"}},
            {"settings": {"workDays": [1, 1]}},
            {"settings": {"workDays": [True]}},
            {"settings": {"olympiadIds": [None]}},
            {"balanceScores": {"work": "8"}},
            {"balanceScores": {"work": float("nan")}},
            {"balanceScores": {"work": True}},
            {"investmentProgress": {"lesson-1": None}},
            {"investmentProgress": {"lesson-1": {"passed": "yes"}}},
            {"completedIds": [None]},
            {"shoppingChecked": [42]},
            {"events": [{"id": "event", "title": "Нет времени"}]},
            {"lectures": [{"id": "class", "title": None}]},
            {"chats": [None]},
            {"chats": [{"id": "chat", "messages": [None]}]},
            {"chats": [{"id": "chat", "messages": [{"role": "system", "content": "Недопустимая роль"}]}]},
            {"chats": [{"id": "chat", "messages": [{"role": "user", "content": None}]}]},
        ]:
            with self.assertRaises(ValueError):
                self.store.write({**before, **mutation})
            self.assertEqual(self.store.read(), before)

    def test_valid_learning_and_chat_state_round_trip(self):
        state = self.store.read()
        state.update(
            balanceScores={"work": 0, "health": 7.5},
            investmentProgress={"lesson-1": {"passed": True, "at": "2026-11-24T10:00:00Z"}},
            chats=[{"id": "finance", "messages": [{"role": "user", "content": "Объясни риск"}, {"role": "assistant", "content": "Начнём с примера."}], "quizIndex": 1}],
            settings={"workDays": [1, 2, 3, 4, 5], "olympiadIds": ["business-informatics"]},
        )
        saved = self.store.write(state, state["revision"])
        self.assertEqual(self.store.read(), saved)


class HTTPTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.root = Path(cls.tmp.name)
        (cls.root / "public").mkdir()
        (cls.root / "public" / "index.html").write_text("<h1>Balance</h1>")
        (cls.root / "secret.env").write_text("SECRET=should-not-leak")
        cls.httpd = server.make_server(0, cls.root / "state.sqlite3", cls.root)
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()
        cls.thread.join(timeout=2)
        cls.tmp.cleanup()

    def request(self, method, path, body=None, headers=None):
        connection = http.client.HTTPConnection("127.0.0.1", self.httpd.server_port, timeout=5)
        connection.request(method, path, body, headers or {})
        response = connection.getresponse()
        payload = response.read().decode()
        result = response.status, dict(response.getheaders()), payload
        connection.close()
        return result

    def test_api_and_static_work(self):
        status, headers, payload = self.request("GET", "/api/health")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(payload)["storage"], "sqlite")
        self.assertIn("Content-Security-Policy", headers)
        self.assertEqual(self.request("GET", "/")[0], 200)

    def test_no_static_traversal_or_database_exposure(self):
        for path in ["/../secret.env", "/%2e%2e/secret.env", "/var/balance.sqlite3", "/.env", "/server.py"]:
            status, _, body = self.request("GET", path)
            self.assertEqual(status, 404)
            self.assertNotIn("should-not-leak", body)

    def test_host_and_origin_are_enforced(self):
        self.assertEqual(self.request("GET", "/api/state", headers={"Host": "evil.example"})[0], 403)
        status, _, _ = self.request("PUT", "/api/state", "{}", {"Content-Type": "application/json", "Origin": "https://evil.example"})
        self.assertEqual(status, 403)
        self.assertEqual(self.request("PUT", "/api/state", "{}")[0], 400)

    def test_put_returns_persisted_state(self):
        status, _, response = self.request("PUT", "/api/state", json.dumps({"tasks": [TASK]}), {"Content-Type": "application/json"})
        self.assertEqual(status, 200)
        saved = json.loads(response)
        self.assertGreater(saved["revision"], 0)
        self.assertEqual(saved["tasks"][0]["id"], "test")

    def test_malformed_chat_backup_is_rejected_without_replacing_state(self):
        before = self.request("GET", "/api/state")[2]
        status, _, response = self.request("PUT", "/api/state", '{"chats":[null]}', {"Content-Type": "application/json"})
        self.assertEqual(status, 400)
        self.assertIn("chats", json.loads(response)["error"])
        self.assertEqual(self.request("GET", "/api/state")[2], before)

    def test_tutor_does_not_fake_ai_connection(self):
        with patch.dict(os.environ, {"LLM_API_KEY": "", "LLM_BASE_URL": "", "LLM_MODEL": ""}):
            status, _, body = self.request("POST", "/api/chat", json.dumps({"messages": [{"role": "user", "content": "Привет"}]}), {"Content-Type": "application/json"})
            self.assertEqual(status, 200)
            self.assertEqual(json.loads(body)["status"], "not_configured")


if __name__ == "__main__":
    unittest.main()
