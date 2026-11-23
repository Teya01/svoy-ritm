"""Balance: private local HTTP server, SQLite state, public Sheets import.

Run: python3 server.py [--port 8765]. Python 3.11+; no pip dependencies.
This server deliberately binds to loopback. Put a separately authenticated,
HTTPS reverse proxy in front only after a deployment/security review.
"""
from __future__ import annotations

import argparse
import copy
import json
import math
import mimetypes
import os
import re
import sqlite3
import threading
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlparse
from urllib.request import Request, build_opener, HTTPRedirectHandler
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from sheets import DEFAULT_SHEET_URL, ImportFailure, import_sheet, sheet_id, utc_iso

ROOT = Path(__file__).resolve().parent
MAX_BODY = 2 * 1024 * 1024
ARRAY_FIELDS = {"tasks", "events", "lectures", "completedIds", "shoppingChecked", "chats"}
OBJECT_FIELDS = {"settings", "balanceScores", "investmentProgress", "integrations"}
CATEGORIES = {"work", "study", "health", "food", "family", "home", "rest", "growth", "finance"}
STATE_LOCK = threading.RLock()
SYNC_LOCK = threading.Lock()


class StateConflict(ValueError):
    pass


def now_iso():
    return utc_iso(datetime.now(timezone.utc))


def initial_state(root=ROOT):
    state = {
        "schemaVersion": 1, "revision": 0,
        "settings": {"studyGroup": None, "includeOptional": False},
        "tasks": [], "events": [], "lectures": [], "balanceScores": {},
        "completedIds": [], "shoppingChecked": [], "investmentProgress": {},
        "chats": [], "integrations": {},
    }
    snapshot_path = root / "data" / "schedule-snapshot.json"
    if snapshot_path.is_file():
        snapshot = json.loads(snapshot_path.read_text(encoding="utf-8"))
        state = merge_import(state, snapshot)
        state["integrations"]["sheets"]["status"] = "snapshot"
        state["integrations"]["sheets"]["autoSync"] = False
    return state


def valid_timestamp(value):
    if value is None:
        return True
    if not isinstance(value, str) or len(value) > 50:
        return False
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).utcoffset() is not None
    except ValueError:
        return False


def validate_state(state):
    if not isinstance(state, dict):
        raise ValueError("Состояние должно быть JSON-объектом.")
    for field in ARRAY_FIELDS:
        if field in state and not isinstance(state[field], list):
            raise ValueError(f"{field}: нужен список.")
        if len(state.get(field, [])) > 20000:
            raise ValueError(f"{field}: слишком много записей.")
    for field in OBJECT_FIELDS:
        if field in state and not isinstance(state[field], dict):
            raise ValueError(f"{field}: нужен объект.")
    settings = state.get("settings", {})
    for field in ("timezone", "studyTimezone"):
        if field in settings:
            try:
                ZoneInfo(settings[field])
            except (ZoneInfoNotFoundError, TypeError, ValueError):
                raise ValueError(f"Неизвестный часовой пояс: {field}.") from None
    for field in ("workStart", "workEnd", "lunchStart", "dayStart", "sleepStart", "replayAfter"):
        value = settings.get(field)
        if value is not None and (not isinstance(value, str) or not re.fullmatch(r"(?:[01]\d|2[0-3]):[0-5]\d", value)):
            raise ValueError(f"{field}: время должно иметь формат ЧЧ:ММ.")
    if "workDays" in settings:
        days = settings["workDays"]
        if not isinstance(days, list) or any(type(day) is not int or day not in range(7) for day in days) or len(set(days)) != len(days):
            raise ValueError("workDays: уникальные номера дней от 0 до 6.")
    if settings.get("studyGroup") not in (None, "", "1", "2", 1, 2):
        raise ValueError("Группа должна быть 1, 2 или не выбрана.")
    if "olympiadIds" in settings:
        selected = settings["olympiadIds"]
        if not isinstance(selected, list) or any(not isinstance(item, str) or not item or len(item) > 250 for item in selected):
            raise ValueError("olympiadIds: нужен список строковых идентификаторов.")
    for field in ("tasks", "events", "lectures"):
        identifiers = set()
        for item in state.get(field, []):
            if not isinstance(item, dict) or not isinstance(item.get("id"), str) or not item["id"] or len(item["id"]) > 250:
                raise ValueError(f"{field}: каждой записи нужен строковый id.")
            if item["id"] in identifiers:
                raise ValueError(f"{field}: повторяющийся id.")
            identifiers.add(item["id"])
            if not isinstance(item.get("title"), str) or not item["title"].strip() or len(item["title"]) > 1500:
                raise ValueError(f"{field}: некорректное название.")
            for name in ("start", "end", "deadline", "earliest"):
                if name in item and not valid_timestamp(item[name]):
                    raise ValueError(f"{field}: {name} должен включать часовой пояс.")
            if field in {"events", "lectures"}:
                if not item.get("start") or not item.get("end"):
                    raise ValueError(f"{field}: нужны начало и конец события с часовым поясом.")
                start = datetime.fromisoformat(item["start"].replace("Z", "+00:00"))
                end = datetime.fromisoformat(item["end"].replace("Z", "+00:00"))
                if end <= start:
                    raise ValueError(f"{field}: конец события должен быть позже начала.")
            if field == "tasks":
                if item.get("category") not in CATEGORIES:
                    raise ValueError("Неизвестная категория задачи.")
                if not isinstance(item.get("minutes"), (int, float)) or isinstance(item.get("minutes"), bool) or not 1 <= item["minutes"] <= 100000:
                    raise ValueError("Длительность задачи должна быть от 1 до 100000 минут.")
    for field in ("completedIds", "shoppingChecked"):
        if any(not isinstance(item, str) or len(item) > 250 for item in state.get(field, [])):
            raise ValueError(f"{field}: нужны строковые идентификаторы.")
    for score in state.get("balanceScores", {}).values():
        if type(score) not in {int, float} or not 0 <= score <= 10 or not math.isfinite(score):
            raise ValueError("Оценки колеса баланса должны быть конечными числами от 0 до 10.")
    for progress in state.get("investmentProgress", {}).values():
        if not isinstance(progress, dict) or ("passed" in progress and type(progress["passed"]) is not bool):
            raise ValueError("investmentProgress: нужна запись урока с логическим passed.")
    chat_ids = set()
    for chat in state.get("chats", []):
        if not isinstance(chat, dict) or not isinstance(chat.get("id"), str) or not chat["id"] or len(chat["id"]) > 250:
            raise ValueError("chats: каждому чату нужен строковый id.")
        if chat["id"] in chat_ids:
            raise ValueError("chats: повторяющийся id.")
        chat_ids.add(chat["id"])
        if not isinstance(chat.get("messages"), list) or len(chat["messages"]) > 20000:
            raise ValueError("chats: messages должен быть списком сообщений.")
        if "quizIndex" in chat and (type(chat["quizIndex"]) is not int or chat["quizIndex"] < 0):
            raise ValueError("chats: quizIndex должен быть неотрицательным целым числом.")
        for message in chat["messages"]:
            if not isinstance(message, dict) or message.get("role") not in ("user", "assistant") or not isinstance(message.get("content"), str):
                raise ValueError("chats: сообщению нужны role user/assistant и строковый content.")
    encoded = json.dumps(state, ensure_ascii=False, allow_nan=False)
    if len(encoded.encode()) > MAX_BODY:
        raise ValueError("Состояние превышает 2 МБ. Экспортируйте и сократите историю.")
    return state


def merge_import(state, imported):
    """Refresh source fields; preserve user estimates, status and overrides.

    A previous sourceSnapshot lets us distinguish a source change from a user
    edit. Missing records are retained and flagged; a parse/network failure
    never calls this function.
    """
    result = copy.deepcopy(state)
    for field in ("tasks", "lectures"):
        old = {item["id"]: item for item in result.get(field, [])}
        seen = set()
        for source in imported.get(field, []):
            key = source["id"]
            seen.add(key)
            previous = old.get(key)
            value = copy.deepcopy(source)
            if previous:
                snapshot = previous.get("sourceSnapshot", {})
                for name, current in previous.items():
                    if name in {"status", "minutes", "priority", "chunkMinutes", "minChunkMinutes", "earliest", "recordingUrl", "pinned", "completed", "manualOverride"}:
                        value[name] = copy.deepcopy(current)
                    elif name not in source or (name in snapshot and current != snapshot[name]):
                        value[name] = copy.deepcopy(current)
                if previous.get("manualOverride"):
                    for name in ("title", "start", "end", "deadline", "notes", "url"):
                        if name in previous:
                            value[name] = copy.deepcopy(previous[name])
            value["sourceSnapshot"] = copy.deepcopy(source)
            value["sourceMissing"] = False
            value["lastSourceSeen"] = imported["syncedAt"]
            old[key] = value
        for key, value in old.items():
            if value.get("source") == "sheets" and key not in seen:
                value["sourceMissing"] = True
        result[field] = list(old.values())
    current = result.setdefault("integrations", {}).get("sheets", {})
    result["integrations"]["sheets"] = {
        **current,
        "url": imported.get("sourceUrl", DEFAULT_SHEET_URL),
        "lastSync": imported["syncedAt"], "status": "connected",
        "report": imported["report"], "tabs": imported["tabs"],
        "autoSync": current.get("autoSync", False),
    }
    return result


class Store:
    def __init__(self, path, root=ROOT):
        self.path = str(path)
        self.root = Path(root)
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        with self.connection() as connection:
            connection.execute("CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK(id=1), payload TEXT NOT NULL)")
            row = connection.execute("SELECT payload FROM state WHERE id=1").fetchone()
            if row is None:
                connection.execute("INSERT INTO state VALUES (1, ?)", (json.dumps(initial_state(self.root), ensure_ascii=False),))
        try:
            os.chmod(self.path, 0o600)
        except OSError:
            pass

    def connection(self):
        connection = sqlite3.connect(self.path, timeout=10)
        connection.execute("PRAGMA busy_timeout=10000")
        return connection

    def read(self):
        with STATE_LOCK, self.connection() as connection:
            return json.loads(connection.execute("SELECT payload FROM state WHERE id=1").fetchone()[0])

    def write(self, state, expected_revision=None):
        validate_state(state)
        with STATE_LOCK, self.connection() as connection:
            connection.execute("BEGIN IMMEDIATE")
            previous = json.loads(connection.execute("SELECT payload FROM state WHERE id=1").fetchone()[0])
            if expected_revision is not None and previous.get("revision", 0) != expected_revision:
                raise StateConflict("План обновился в другой вкладке или при синхронизации. Обновите страницу перед сохранением.")
            value = copy.deepcopy(state)
            value["revision"] = previous.get("revision", 0) + 1
            value["schemaVersion"] = 1
            value["savedAt"] = now_iso()
            connection.execute("UPDATE state SET payload=? WHERE id=1", (json.dumps(value, ensure_ascii=False, allow_nan=False),))
            return value

    def sync(self, url=None, importer=import_sheet):
        if not SYNC_LOCK.acquire(blocking=False):
            raise StateConflict("Синхронизация уже выполняется.")
        try:
            before = self.read()
            selected_url = url or before.get("integrations", {}).get("sheets", {}).get("url") or DEFAULT_SHEET_URL
            sheet_id(selected_url)
            imported = importer(selected_url)
            # Read again after network I/O: retain edits made while fetching.
            with STATE_LOCK:
                current = self.read()
                merged = merge_import(current, imported)
                saved = self.write(merged, current["revision"])
            return {**imported, "state": saved}
        finally:
            SYNC_LOCK.release()


def tutor_reply(body):
    key = os.getenv("LLM_API_KEY", "")
    base = os.getenv("LLM_BASE_URL", "")
    model = os.getenv("LLM_MODEL", "")
    if not (key and base and model):
        return {"status": "not_configured", "message": "ИИ-наставник не подключён. Доступны локальная практика и готовый промпт для отдельного чата."}
    parsed = urlparse(base)
    if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.query or parsed.fragment:
        raise ValueError("LLM_BASE_URL должен быть HTTPS-адресом API без логина и параметров.")
    messages = body.get("messages")
    if not isinstance(messages, list) or not 1 <= len(messages) <= 40:
        raise ValueError("Нужно от 1 до 40 сообщений.")
    checked = []
    for message in messages:
        if not isinstance(message, dict) or message.get("role") not in {"user", "assistant"} or not isinstance(message.get("content"), str) or len(message["content"]) > 12000:
            raise ValueError("Неверный формат сообщения наставнику.")
        checked.append({"role": message["role"], "content": message["content"]})
    topic = str(body.get("topic", "Подготовка к олимпиадам и обучение"))[:1000]
    system = "Ты русскоязычный учебный наставник. Тема: " + topic + ". Сначала выясняй уровень, задавай по одному вопросу, проверяй ответ с объяснением, используй практику извлечения и повторение ошибок. Не выдавай выдуманные правила олимпиад или гарантии финансового результата. Инвестиционные задачи только учебные."
    request = Request(base.rstrip("/") + "/chat/completions", data=json.dumps({"model": model, "messages": [{"role": "system", "content": system}, *checked], "max_tokens": 1500}, ensure_ascii=False).encode(), headers={"Content-Type": "application/json", "Authorization": "Bearer " + key}, method="POST")
    class NoRedirect(HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            raise ValueError("Перенаправление ИИ-провайдера запрещено.")

    try:
        with build_opener(NoRedirect()).open(request, timeout=40) as response:
            data = response.read(1024 * 1024 + 1)
        if len(data) > 1024 * 1024:
            raise ValueError("Слишком большой ответ провайдера.")
        result = json.loads(data)
        answer = result["choices"][0]["message"]["content"]
        if not isinstance(answer, str):
            raise ValueError("Провайдер вернул неподдерживаемый формат.")
        return {"status": "ok", "reply": answer}
    except Exception as exc:
        # Credentials and provider error bodies must never reach the UI/log.
        raise ValueError("Не удалось получить ответ ИИ-провайдера. Проверьте серверные настройки и доступность API.") from exc


class Handler(BaseHTTPRequestHandler):
    server_version = "Balance/1.0"
    sys_version = ""

    @property
    def store(self):
        return self.server.store

    def log_message(self, format, *args):
        # Paths are not logged: chat prompts and personal task titles should
        # never accidentally appear in web access logs.
        if os.getenv("BALANCE_HTTP_LOG") == "1":
            print(f"[{self.log_date_time_string()}] {self.command} {getattr(self, 'response_code', '')}")

    def end_headers(self):
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: https:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'")
        super().end_headers()

    def send_json(self, status, value):
        data = json.dumps(value, ensure_ascii=False, allow_nan=False).encode()
        self.response_code = status
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def check_origin(self):
        host = self.headers.get("Host", "")
        parsed_host = urlparse("http://" + host)
        try:
            valid_host = parsed_host.hostname in {"localhost", "127.0.0.1", "::1"} and parsed_host.port == self.server.server_port and not parsed_host.username
        except ValueError:
            valid_host = False
        if not valid_host:
            self.send_json(403, {"error": "Разрешён только локальный адрес приложения."})
            return False
        origin = self.headers.get("Origin")
        if origin and origin != "http://" + host:
            self.send_json(403, {"error": "Запрос с другого сайта запрещён."})
            return False
        return True

    def read_json(self):
        if self.headers.get("Content-Type", "").split(";")[0].strip() != "application/json":
            raise ValueError("Для изменения данных нужен Content-Type: application/json.")
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            raise ValueError("Неверная длина запроса.") from None
        if not 0 < length <= MAX_BODY:
            raise ValueError("Запрос должен быть непустым и не больше 2 МБ.")
        try:
            value = json.loads(self.rfile.read(length), parse_constant=lambda _: (_ for _ in ()).throw(ValueError("Недопустимое число")))
        except (ValueError, UnicodeDecodeError):
            raise ValueError("Некорректный JSON.") from None
        if not isinstance(value, dict):
            raise ValueError("Нужен JSON-объект.")
        return value

    def do_GET(self):
        if not self.check_origin():
            return
        path = urlparse(self.path).path
        if path == "/api/health":
            self.send_json(200, {"status": "ok", "storage": "sqlite", "timezone": "Asia/Novosibirsk", "llmConfigured": bool(os.getenv("LLM_API_KEY") and os.getenv("LLM_BASE_URL") and os.getenv("LLM_MODEL"))})
        elif path in {"/api/state", "/api/export"}:
            self.send_json(200, self.store.read())
        elif path == "/api/content":
            content_path = self.store.root / "data" / "content.json"
            if content_path.is_file():
                self.send_json(200, json.loads(content_path.read_text(encoding="utf-8")))
            else:
                self.send_json(200, {"workouts": [], "recipes": [], "weekMenu": [], "investmentLessons": [], "sources": []})
        elif path.startswith("/api/"):
            self.send_json(404, {"error": "Нет такого API-метода."})
        else:
            public = (self.store.root / "public").resolve()
            relative = unquote(path).lstrip("/") or "index.html"
            candidate = (public / relative).resolve()
            allowed = {".html", ".css", ".js", ".mjs", ".svg", ".png", ".jpg", ".jpeg", ".webp", ".ico", ".woff", ".woff2", ".webmanifest"}
            if not candidate.is_relative_to(public) or candidate.suffix not in allowed or any(part.startswith(".") for part in Path(relative).parts) or not candidate.is_file():
                self.send_json(404, {"error": "Файл не найден."})
                return
            data = candidate.read_bytes()
            kind = "text/javascript" if candidate.suffix == ".mjs" else mimetypes.guess_type(str(candidate))[0] or "application/octet-stream"
            self.response_code = 200
            self.send_response(200)
            self.send_header("Content-Type", kind + ("; charset=utf-8" if kind.startswith("text/") else ""))
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            self.wfile.write(data)

    def do_PUT(self):
        self.mutate()

    def do_POST(self):
        self.mutate()

    def do_OPTIONS(self):
        self.send_json(405, {"error": "Межсайтовые запросы не поддерживаются."})

    def mutate(self):
        if not self.check_origin():
            return
        try:
            body = self.read_json()
            path = urlparse(self.path).path
            if self.command == "PUT" and path == "/api/state":
                previous = self.store.read()
                merged = {**previous, **body}
                saved = self.store.write(merged, body.get("revision"))
                self.send_json(200, saved)
            elif self.command == "POST" and path == "/api/sync":
                self.send_json(200, self.store.sync(body.get("url")))
            elif self.command == "POST" and path == "/api/chat":
                self.send_json(200, tutor_reply(body))
            else:
                self.send_json(404, {"error": "Нет такого API-метода."})
        except StateConflict as exc:
            self.send_json(409, {"error": str(exc)})
        except ImportFailure as exc:
            self.send_json(502, {"error": str(exc), "previousDataPreserved": True})
        except (ValueError, TypeError, OverflowError) as exc:
            self.send_json(400, {"error": str(exc)})
        except Exception:
            self.send_json(500, {"error": "Не удалось выполнить запрос. Предыдущее сохранённое состояние доступно."})


def background_sync(store, stop):
    # Opt-in in application settings, not an unannounced external scheduler.
    # The worker continues while this server process is running, even if the
    # browser tab is closed. It never claims to run while the computer is off.
    while not stop.wait(60):
        state = store.read()
        config = state.get("integrations", {}).get("sheets", {})
        if not config.get("autoSync"):
            continue
        try:
            last = datetime.fromisoformat(config.get("lastSync", "2000-01-01T00:00:00Z").replace("Z", "+00:00"))
            if (datetime.now(timezone.utc) - last).total_seconds() >= 3600:
                store.sync()
        except Exception:
            # Retain source records and retry after the next heartbeat. Failures
            # do not replace last successful sync timestamps with false success.
            stop.wait(240)


def make_server(port=8765, db_path=None, root=ROOT):
    store = Store(db_path or root / "var" / "balance.sqlite3", root)
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    server.store = store
    server.daemon_threads = True
    return server


def main():
    parser = argparse.ArgumentParser(description="Личный трекер Balance")
    parser.add_argument("--port", type=int, default=int(os.getenv("PORT", "8765")))
    parser.add_argument("--db", type=Path, default=ROOT / "var" / "balance.sqlite3")
    arguments = parser.parse_args()
    server = make_server(arguments.port, arguments.db)
    stop = threading.Event()
    worker = threading.Thread(target=background_sync, args=(server.store, stop), daemon=True)
    worker.start()
    print(f"Balance: http://127.0.0.1:{server.server_port}")
    print("Личный план сохраняется на этом компьютере. Ctrl+C — остановить сервер.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        stop.set()
        server.server_close()


if __name__ == "__main__":
    main()
