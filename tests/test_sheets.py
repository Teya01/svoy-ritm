import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import sheets


WORKBOOK = "1KhC6MmvjmeRA1uV54ZYmF5cb1FIWmhtbE8oh7OuB5CY"


def grid(rows):
    return '<table class="waffle"><tbody>' + "".join(
        f'<tr><th id="0R{index}">{index+1}</th>{row}</tr>' for index, row in enumerate(rows)
    ) + "</tbody></table>"


class SheetTests(unittest.TestCase):
    def test_url_restricts_network_destination(self):
        self.assertEqual(sheets.sheet_id(sheets.DEFAULT_SHEET_URL), WORKBOOK)
        self.assertEqual(sheets.sheet_id(sheets.DEFAULT_SHEET_URL.replace("/spreadsheets/d/", "/spreadsheets/u/0/d/")), WORKBOOK)
        for value in ["http://127.0.0.1", "https://docs.google.com.evil.example/spreadsheets/d/abcd", "https://user@docs.google.com/spreadsheets/d/abcdefghijk", "https://docs.google.com:9999/spreadsheets/d/abcdefghijk"]:
            with self.assertRaises(sheets.ImportFailure):
                sheets.sheet_id(value)

    def test_groups_shared_links_and_moscow_time(self):
        html = grid([
            '<td colspan="6">Ноябрь 2026</td>',
            '<td>23</td><td>24</td>',
            '<td rowspan="2"><b>Математика для анализа данных</b><br>Диана Миронидис, лекция<br>19:40-21:00 <a href="https://www.google.com/url?q=https://example.org/meeting&amp;sa=D">ссылка</a></td>'
            '<td rowspan="2"><b>Python для анализа данных</b><br>Александр Груздев, 2 группа<br>18:10-19:30<br>19:40-21:00<br><a href="https://example.org/python">ссылка</a></td>',
            '<td></td>',
        ])
        events, warnings = sheets.parse_schedule(sheets.html_cells(html), WORKBOOK)
        self.assertFalse(warnings)
        self.assertEqual(len(events), 3)
        self.assertEqual(events[0]["start"], "2026-11-23T16:40:00Z")
        self.assertEqual(events[0]["type"], "lecture")
        self.assertEqual(events[0]["url"], "https://example.org/meeting")
        self.assertEqual([event["group"] for event in events[1:]], ["2", "2"])
        self.assertTrue(all(event["url"] == "https://example.org/python" for event in events[1:]))

    def test_transfer_does_not_invent_new_time(self):
        html = grid([
            '<td>Ноябрь 2026</td>', '<td>26</td>',
            '<td><b>Python для анализа данных</b><br>1 группа<br>18:10-19:30<br>перенос на 19.12<br><b>Нейросети</b><br>лекция<br>19:40-21:00<br>перенос на 21.11</td>',
        ])
        events, warnings = sheets.parse_schedule(sheets.html_cells(html), WORKBOOK)
        self.assertEqual(events, [])
        self.assertEqual(len(warnings), 2)
        self.assertIn("19.12", warnings[0])

    def test_exact_deadline_punctuation_and_editable_estimate(self):
        html = grid([
            '<td>Ноябрь 2026</td>', '<td>25</td>',
            '<td>Автоматизация маркетинга<br><br>2 домашнее задание<br>Дедлайн: 25 ноября. 23:59<br><a href="https://example.org/task">Задание</a></td>',
        ])
        tasks, warnings = sheets.parse_deadlines(sheets.html_cells(html), WORKBOOK)
        self.assertFalse(warnings)
        self.assertEqual(tasks[0]["deadline"], "2026-11-25T20:59:00Z")
        self.assertTrue(tasks[0]["estimate"])
        self.assertEqual(tasks[0]["minutes"], 120)
        self.assertEqual(tasks[0]["url"], "https://example.org/task")

    def test_unknown_time_is_reported_without_fabrication(self):
        html = grid(['<td>Ноябрь 2026</td>', '<td>25</td>', '<td>Математика<br>Домашнее задание<br>Дедлайн: скоро</td>'])
        tasks, warnings = sheets.parse_deadlines(sheets.html_cells(html), WORKBOOK)
        self.assertEqual(tasks, [])
        self.assertEqual(len(warnings), 1)

    def test_month_rollover_and_explicit_calendar_year(self):
        html = grid([
            '<td>Декабрь 2026</td>', '<td>31</td>', '<td><b>Математика</b><br>лекция<br>19:40-21:00</td>',
            '<td>Январь 2027</td>', '<td>1</td>', '<td><b>Математика</b><br>лекция<br>18:10-19:30</td>',
        ])
        events, _ = sheets.parse_schedule(sheets.html_cells(html), WORKBOOK)
        self.assertEqual([item["sourceDate"] for item in events], ["2026-12-31", "2027-01-01"])

    def test_snapshot_real_source_deadlines_and_group_metadata(self):
        snapshot = json.loads((Path(__file__).resolve().parents[1] / "data" / "schedule-snapshot.json").read_text())
        tasks = snapshot["tasks"]
        self.assertTrue(any(task["deadline"] == "2026-11-25T20:59:00Z" and "Автоматизация" in task["title"] for task in tasks))
        self.assertTrue(any(task["deadline"] == "2026-12-11T20:59:00Z" and "Python" in task["title"] for task in tasks))
        self.assertTrue(any(event["group"] == "1" for event in snapshot["lectures"]))
        self.assertTrue(any(event["group"] == "2" for event in snapshot["lectures"]))
        self.assertTrue(all(event["sourceTimezone"] == "Europe/Moscow" for event in snapshot["lectures"]))
        self.assertTrue(all(tab["gid"] != "854383079" for tab in snapshot["tabs"]))


if __name__ == "__main__":
    unittest.main()
