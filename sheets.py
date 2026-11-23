"""Read-only importer for public Google Sheets calendar grids (standard library).

The original workbook has one cell per calendar day, rich-text meeting links,
group-specific classes and handwritten transfer notices. No Google credentials
are required or stored. A failed/ambiguous import never invents dates.
"""
from __future__ import annotations

import csv
import hashlib
import io
import json
import re
from dataclasses import dataclass, field
from datetime import date, datetime, time, timedelta, timezone
from html.parser import HTMLParser
from urllib.parse import parse_qs, urlencode, urlparse
from urllib.request import Request, build_opener, HTTPRedirectHandler
from zoneinfo import ZoneInfo

DEFAULT_SHEET_URL = "https://docs.google.com/spreadsheets/d/1KhC6MmvjmeRA1uV54ZYmF5cb1FIWmhtbE8oh7OuB5CY/htmlview#gid=1610240192"
MOSCOW = ZoneInfo("Europe/Moscow")
MONTHS = {
    "январ": 1, "феврал": 2, "март": 3, "апрел": 4, "ма": 5,
    "июн": 6, "июл": 7, "август": 8, "сентябр": 9,
    "октябр": 10, "ноябр": 11, "декабр": 12,
}
MONTH_PATTERN = "(?:январ[ья]|феврал[ья]|март[а]?|апрел[ья]|ма[йя]|июн[ья]|июл[ья]|август[а]?|сентябр[ья]|октябр[ья]|ноябр[ья]|декабр[ья])"
MONTH_YEAR = re.compile(rf"({MONTH_PATTERN})\s+(20\d{{2}})", re.I)
TIME_RANGE = re.compile(r"\b([0-2]?\d)[:.]([0-5]\d)\s*[–—-]\s*([0-2]?\d)[:.]([0-5]\d)\b")
GROUP = re.compile(r"(?:групп[аы]\s*([12])|([12])\s*групп[аы])", re.I)


class ImportFailure(ValueError):
    """An understandable import error safe to show in the application."""


def utc_iso(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def month_number(value: str) -> int | None:
    return next((number for prefix, number in MONTHS.items() if value.lower().startswith(prefix)), None)


def source_id(kind: str, *parts: object) -> str:
    digest = hashlib.sha256("|".join(map(str, parts)).encode()).hexdigest()[:20]
    return f"sheets-{kind}-{digest}"


def clean_url(value: str) -> str | None:
    value = value.strip()
    parsed = urlparse(value)
    if parsed.hostname in {"www.google.com", "google.com"} and parsed.path == "/url":
        value = parse_qs(parsed.query).get("q", [""])[0]
        parsed = urlparse(value)
    if parsed.scheme in {"http", "https"} and parsed.hostname and not parsed.username:
        return value
    return None


def sheet_id(url: str) -> str:
    parsed = urlparse(url)
    match = re.fullmatch(r"/spreadsheets/(?:u/\d+/)?d/([A-Za-z0-9_-]{10,150})(?:/.*)?", parsed.path)
    if parsed.scheme != "https" or parsed.hostname != "docs.google.com" or parsed.port not in {None, 443} or parsed.username or not match:
        raise ImportFailure("Нужна HTTPS-ссылка на таблицу docs.google.com/spreadsheets/d/…")
    return match.group(1)


class SafeGoogleRedirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        target = urlparse(newurl)
        host = target.hostname or ""
        if target.scheme != "https" or not (host == "docs.google.com" or host.endswith(".googleusercontent.com")):
            raise ImportFailure("Google перенаправил запрос на страницу входа. Нужен доступ к таблице по ссылке.")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def fetch_text(url: str) -> str:
    try:
        with build_opener(SafeGoogleRedirects()).open(Request(url, headers={"User-Agent": "BalancePersonalTracker/1.0"}), timeout=25) as response:
            data = response.read(4 * 1024 * 1024 + 1)
            if len(data) > 4 * 1024 * 1024:
                raise ImportFailure("Лист слишком большой: ограничение импорта — 4 МБ.")
            return data.decode("utf-8-sig")
    except ImportFailure:
        raise
    except Exception as exc:
        raise ImportFailure(f"Не удалось прочитать Google Sheets ({type(exc).__name__}). Проверьте доступ по ссылке и сеть.") from exc


@dataclass
class Cell:
    row: int
    column: int
    text: str = ""
    links: list[dict] = field(default_factory=list)
    bold: list[tuple[int, int]] = field(default_factory=list)


class GridParser(HTMLParser):
    """Expand column positions while respecting Google's sparse row numbers."""
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.cells: list[Cell] = []
        self.row = -1
        self.col = 0
        self.cell: Cell | None = None
        self.spans: dict[int, int] = {}
        self.stack: list[tuple[str, int, bool]] = []
        self.link: tuple[int, str] | None = None
        self.in_table = False

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag == "table" and "waffle" in a.get("class", ""):
            self.in_table = True
        if not self.in_table:
            return
        if tag == "tr":
            self.row += 1
            self.col = 0
        elif tag == "th":
            row_match = re.search(r"R(\d+)$", a.get("id", ""))
            if row_match:
                self.row = int(row_match.group(1))
        elif tag == "td":
            while self.spans.get(self.col, -1) >= self.row:
                self.col += 1
            self.cell = Cell(self.row, self.col)
            width = int(a.get("colspan", "1"))
            height = int(a.get("rowspan", "1"))
            for column in range(self.col, self.col + width):
                self.spans[column] = self.row + height - 1
            self.col += width
            self.stack = []
            self.link = None
        elif self.cell is not None:
            if tag == "br":
                self.cell.text += "\n"
            elif tag == "a":
                link = clean_url(a.get("href", ""))
                if link:
                    self.link = (len(self.cell.text), link)
            if tag in {"span", "b", "strong", "i", "em", "div"}:
                is_bold = tag in {"b", "strong"} or bool(re.search(r"font-weight\s*:\s*(?:bold|[7-9]00)", a.get("style", "")))
                self.stack.append((tag, len(self.cell.text), is_bold))

    def handle_endtag(self, tag):
        if tag == "table":
            self.in_table = False
        if self.cell is None:
            return
        if tag == "td":
            self.cells.append(self.cell)
            self.cell = None
        elif tag == "a" and self.link:
            start, url = self.link
            self.cell.links.append({"offset": start, "url": url, "label": self.cell.text[start:].strip()})
            self.link = None
        elif tag in {"span", "b", "strong", "i", "em", "div"}:
            for index in range(len(self.stack) - 1, -1, -1):
                name, start, bold = self.stack[index]
                if name == tag:
                    if bold:
                        self.cell.bold.append((start, len(self.cell.text)))
                    del self.stack[index:]
                    break

    def handle_data(self, data):
        if self.cell is not None:
            self.cell.text += data


def html_cells(text: str) -> list[Cell]:
    parser = GridParser()
    parser.feed(text)
    if not parser.cells:
        raise ImportFailure("В ответе нет календарной таблицы. Возможно, требуется вход в Google.")
    return parser.cells


def csv_cells(text: str) -> list[Cell]:
    if text.lstrip().startswith("<"):
        raise ImportFailure("Вместо CSV получена страница входа.")
    return [Cell(r, c, value) for r, row in enumerate(csv.reader(io.StringIO(text))) for c, value in enumerate(row) if value.strip()]


def dated_cells(cells: list[Cell], warnings: list[str]):
    """Yield only substantive cells under an explicitly dated month/year."""
    year = month = None
    dates: dict[int, date] = {}
    for cell in sorted(cells, key=lambda c: (c.row, c.column)):
        text = cell.text.strip()
        month_match = MONTH_YEAR.search(text)
        if month_match:
            month = month_number(month_match.group(1))
            year = int(month_match.group(2))
            dates = {}
            continue
        if not text or re.search(r"ПОНЕДЕЛЬНИК|ВТОРНИК|СРЕДА|ЧЕТВЕРГ|ПЯТНИЦА|СУББОТА|ВОСКРЕСЕНЬЕ", text, re.I):
            continue
        day_match = re.fullmatch(r"(\d{1,2})(?:\s+КОНФ[^\n]*)?", text, re.I)
        if day_match and month and year:
            try:
                dates[cell.column] = date(year, month, int(day_match.group(1)))
            except ValueError:
                warnings.append(f"Строка {cell.row + 1}: некорректная дата «{text}».")
            continue
        if cell.column in dates:
            yield dates[cell.column], cell
        elif TIME_RANGE.search(text) or "Дедлайн:" in text:
            warnings.append(f"Строка {cell.row + 1}: нет однозначной календарной даты; запись не импортирована.")


def _subject(cell: Cell, offset: int) -> tuple[str, int]:
    candidates = [(start, cell.text[start:end].strip()) for start, end in cell.bold if start <= offset]
    candidates = [(start, value) for start, value in candidates if value and not TIME_RANGE.search(value) and not re.match(r"(?:Тема|ссылка|перенос)", value, re.I)]
    if candidates:
        start, value = sorted(candidates)[-1]
        return " ".join(value.split()), start
    # CSV loses formatting. Subject headings are separated from instructor/type
    # lines; a new heading follows a blank line. The familiar structural fields
    # below are not treated as subjects.
    prefix = cell.text[:offset]
    candidates = []
    position = 0
    for line in prefix.splitlines(keepends=True):
        value = line.strip()
        if value and not TIME_RANGE.search(value) and not re.search(r"ссылка|Тема|перенос|групп|лекци|семинар|^[•🔗👁]|,", value, re.I):
            if not candidates or re.search(r"^(?:Python|Математика|Автоматизация|Нейросети|Продлёнка|Встреча|Семинар наставника)", value, re.I):
                candidates.append((position, value))
        position += len(line)
    return (candidates[-1][1], candidates[-1][0]) if candidates else ("Занятие — уточните название", 0)


def parse_schedule(cells: list[Cell], workbook: str, gid: str = "0") -> tuple[list[dict], list[str]]:
    lectures, warnings = [], []
    source_url = f"https://docs.google.com/spreadsheets/d/{workbook}/htmlview#gid={gid}"
    for day, cell in dated_cells(cells, warnings):
        ranges = list(TIME_RANGE.finditer(cell.text))
        if not ranges and "сессия" in cell.text.lower():
            warnings.append(f"{day.isoformat()}: отмечена сессия без времени и предмета; конкретные экзамены нужно добавить после публикации.")
        for index, match in enumerate(ranges):
            title, subject_start = _subject(cell, match.start())
            next_subject = min((s for s, _ in cell.bold if s > match.end()), default=len(cell.text))
            tail = cell.text[match.end():next_subject]
            transfer = re.search(r"перенос\s+на\s+(\d{1,2}\.\d{1,2})", tail, re.I)
            if transfer:
                warnings.append(f"{day.isoformat()} {match.group(0)}: «{title}» перенесено на {transfer.group(1)}. Старая пара исключена; время берётся только из записи целевого дня.")
                continue
            context = cell.text[subject_start:match.start()]
            groups = list(GROUP.finditer(context))
            group = next((g for g in groups[-1].groups() if g), None) if groups else None
            types = list(re.finditer(r"лекци\w*|семинар\w*|экзамен\w*|зач[её]т\w*", context, re.I))
            word = types[-1].group().lower() if types else ""
            kind = "lecture" if word.startswith("лекци") else "seminar" if word.startswith("семинар") else "exam" if word else "class"
            try:
                start = datetime.combine(day, time(int(match.group(1)), int(match.group(2))), MOSCOW)
                end = datetime.combine(day, time(int(match.group(3)), int(match.group(4))), MOSCOW)
                if end <= start:
                    end += timedelta(days=1)
                if (end - start).total_seconds() > 8 * 3600:
                    raise ValueError("Слишком длинная пара")
            except ValueError:
                warnings.append(f"{day.isoformat()}: непонятный интервал «{match.group(0)}»; запись пропущена.")
                continue
            # A single URL can follow two consecutive time ranges for the same
            # subject. Reuse only links inside that subject's block.
            relevant_links = [link for link in cell.links if match.end() <= link["offset"] < next_subject]
            url = relevant_links[0]["url"] if relevant_links else source_url
            optional = bool(re.search(r"опц\.?|продлёнка|продленка", title, re.I))
            lectures.append({
                "id": source_id("class", workbook, day, title, group, match.group(0)),
                "title": title,
                "start": utc_iso(start), "end": utc_iso(end),
                "sourceTimezone": "Europe/Moscow", "type": kind,
                "sourceTypeUnknown": not bool(word), "group": group,
                "optional": optional, "source": "sheets", "url": url,
                "sourceUrl": source_url, "sourceCell": f"{chr(65 + cell.column)}{cell.row + 1}",
                "sourceDate": day.isoformat(), "sourceTime": match.group(0),
                "notes": cell.text[subject_start:next_subject].strip(),
                "recordingUrl": None,
            })
    lectures = list({item["id"]: item for item in lectures}.values())
    return sorted(lectures, key=lambda item: (item["start"], item["title"])), warnings


def parse_deadlines(cells: list[Cell], workbook: str, gid: str = "1610240192") -> tuple[list[dict], list[str]]:
    tasks, warnings = [], []
    source_url = f"https://docs.google.com/spreadsheets/d/{workbook}/htmlview#gid={gid}"
    for calendar_day, cell in dated_cells(cells, warnings):
        text = cell.text.strip()
        if not re.search(r"домашн|лаборатор|дедлайн", text, re.I):
            continue
        match = re.search(rf"[Дд]едлайн\s*:\s*(\d{{1,2}})\s+({MONTH_PATTERN})(?:\s+(20\d{{2}}))?\s*[,;.]?\s*(\d{{1,2}}):(\d{{2}})", text, re.I)
        if not match:
            warnings.append(f"{calendar_day.isoformat()}, {chr(65 + cell.column)}{cell.row + 1}: не найден точный срок ДЗ; добавьте его вручную.")
            continue
        try:
            deadline_day = date(int(match.group(3) or calendar_day.year), month_number(match.group(2)), int(match.group(1)))
            if deadline_day != calendar_day:
                warnings.append(f"{chr(65 + cell.column)}{cell.row + 1}: дата ячейки {calendar_day.isoformat()} отличается от явного дедлайна {deadline_day.isoformat()}; использован текст дедлайна.")
            deadline = datetime.combine(deadline_day, time(int(match.group(4)), int(match.group(5))), MOSCOW)
        except (TypeError, ValueError):
            warnings.append(f"Строка {cell.row + 1}: некорректный срок ДЗ; запись пропущена.")
            continue
        lines = [line.strip() for line in text.splitlines() if line.strip()]
        subject = lines[0]
        assignment = next((line for line in lines[1:] if re.search(r"домашн[её]е задание|лабораторная работа|проект|выбор группы", line, re.I)), "Домашнее задание")
        assignment = re.sub(r"^[^А-Яа-яA-Za-z0-9]+", "", assignment)
        urls = [link["url"] for link in cell.links]
        urls += [clean_url(value.rstrip(".,)")) for value in re.findall(r"https?://\S+", text)]
        urls = list(dict.fromkeys(url for url in urls if url))
        # Two hours is an editable planning estimate, never a value attributed
        # to the university. Source deadline remains exact to the minute.
        tasks.append({
            "id": source_id("homework", workbook, subject, assignment, deadline_day),
            "title": f"{subject} · {assignment}", "category": "study",
            "minutes": 120, "estimate": True,
            "estimateNote": "Начальная оценка 2 часа; уточните после просмотра задания.",
            "priority": "high", "deadline": utc_iso(deadline), "earliest": None,
            "chunkMinutes": 50, "minChunkMinutes": 20, "status": "todo",
            "notes": text, "url": urls[0] if urls else source_url, "links": urls,
            "source": "sheets", "sourceUrl": source_url,
            "sourceCell": f"{chr(65 + cell.column)}{cell.row + 1}",
            "sourceTimezone": "Europe/Moscow", "group": None,
        })
    return sorted({item["id"]: item for item in tasks}.values(), key=lambda item: item["deadline"]), warnings


def discover_tabs(html: str) -> list[dict]:
    tabs = []
    for name, gid in re.findall(r'items\.push\(\{name:\s*"([^"\n]+)".*?gid:\s*"(-?\d+)"', html):
        tabs.append({"name": name, "gid": gid})
    return tabs


def import_sheet(url: str = DEFAULT_SHEET_URL, fetcher=fetch_text) -> dict:
    workbook = sheet_id(url)
    base = f"https://docs.google.com/spreadsheets/d/{workbook}"
    root = fetcher(base + "/htmlview")
    tabs = discover_tabs(root)
    if not tabs:
        raise ImportFailure("Не удалось определить вкладки таблицы. Нужны «расписание» и «дедлайны».")
    schedule_tab = next((tab for tab in tabs if tab["name"].strip().lower() in {"расписание", "schedule"}), None)
    deadlines_tab = next((tab for tab in tabs if "дедлайн" in tab["name"].lower() or "deadline" in tab["name"].lower()), None)
    if not schedule_tab or not deadlines_tab:
        raise ImportFailure("Нужны обе вкладки: «расписание» и «дедлайны». Существующий план сохранён.")
    reports = []
    imported = []
    for tab in (schedule_tab, deadlines_tab):
        try:
            cells = html_cells(fetcher(base + "/htmlview/sheet?" + urlencode({"headers": "true", "gid": tab["gid"]})))
        except ImportFailure:
            cells = csv_cells(fetcher(base + "/gviz/tq?" + urlencode({"tqx": "out:csv", "gid": tab["gid"]})))
            reports.append(f"Вкладка «{tab['name']}» прочитана через CSV; форматирование и часть ссылок могли быть недоступны.")
        parse = parse_schedule if tab is schedule_tab else parse_deadlines
        entries, warnings = parse(cells, workbook, tab["gid"])
        if tab is deadlines_tab and not entries and any(re.search(r"дедлайн\s*:", cell.text, re.I) for cell in cells):
            raise ImportFailure("Во вкладке есть дедлайны, но даты не распознаны. Существующие задачи сохранены; проверьте формат ячеек.")
        imported.append(entries)
        reports.extend(warnings)
    lectures, tasks = imported
    if not lectures:
        raise ImportFailure("В расписании не распознано ни одного занятия. Старые данные сохранены; проверьте формат листа.")
    fetched = utc_iso(datetime.now(timezone.utc))
    return {
        "lectures": lectures, "tasks": tasks,
        "syncedAt": fetched, "sourceUrl": url,
        "tabs": [schedule_tab, deadlines_tab],
        "report": {
            "lectureCount": len(lectures), "taskCount": len(tasks),
            "groupSpecificCount": sum(bool(item["group"]) for item in lectures),
            "optionalCount": sum(item["optional"] for item in lectures),
            "dateFrom": min(item["sourceDate"] for item in lectures),
            "dateTo": max(item["sourceDate"] for item in lectures),
            "sourceTimezone": "Europe/Moscow", "warnings": reports,
            "notes": ["Длительность ДЗ — редактируемая оценка, срок сдачи взят из таблицы.",
                      "Ссылки на онлайн-занятия не подтверждают наличие записей.",
                      "Группу и факультативные занятия выбирает пользователь; распределение студентов не скачивается.",
                      "Расписание помечено автором как предварительное."],
        },
    }


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser(description="Импорт расписания и дедлайнов Google Sheets")
    parser.add_argument("--url", default=DEFAULT_SHEET_URL)
    parser.add_argument("--output")
    arguments = parser.parse_args()
    result = import_sheet(arguments.url)
    output = json.dumps(result, ensure_ascii=False, indent=2)
    if arguments.output:
        from pathlib import Path
        Path(arguments.output).write_text(output + "\n", encoding="utf-8")
        print(json.dumps(result["report"], ensure_ascii=False, indent=2))
    else:
        print(output)
