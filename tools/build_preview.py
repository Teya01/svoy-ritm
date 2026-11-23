"""Build a dependency-free, self-contained local HTML edition.

Reads only shipped content and initial state, never the user's live SQLite DB.
Default output: dist/svoy-ritm.html. External Google Fonts are opt-in.
"""
from __future__ import annotations

import argparse
import base64
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from server import initial_state  # noqa: E402


def script_safe(source: str) -> str:
    """HTML's raw-text parser must never see an embedded closing script tag."""
    return re.sub(r"</script", r"<\\/script", source, flags=re.I)


def build(output: Path, web_fonts: bool = False) -> Path:
    public = ROOT / "public"
    html = (public / "index.html").read_text(encoding="utf-8")
    css = (public / "styles.css").read_text(encoding="utf-8")
    scheduler = (public / "scheduler.mjs").read_text(encoding="utf-8")
    app = (public / "app.mjs").read_text(encoding="utf-8")
    content = json.loads((ROOT / "data" / "content.json").read_text(encoding="utf-8"))

    exported = re.findall(r"^export\s+(?:async\s+)?(?:function|const|let|class)\s+([A-Za-z_$][\w$]*)", scheduler, re.M)
    if not exported:
        raise ValueError("Не найдены экспорты планировщика.")
    scheduler = re.sub(r"^export\s+", "", scheduler, flags=re.M)
    import_pattern = r"^import\s*\{([^}]+)\}\s*from\s*['\"]\./scheduler\.mjs['\"];?\s*"
    imports = re.search(import_pattern, app, flags=re.M)
    if not imports:
        raise ValueError("Ожидался именованный импорт scheduler.mjs в app.mjs.")
    imported = [name.strip() for name in imports.group(1).split(",") if name.strip()]
    if any(name not in exported for name in imported):
        raise ValueError("Интерфейс импортирует неизвестные экспорты планировщика.")
    app = re.sub(import_pattern, "", app, count=1, flags=re.M)
    if re.search(r"^\s*(?:import|export)\s", app, flags=re.M):
        raise ValueError("Обнаружен дополнительный модульный импорт: обновите сборщик явно.")

    if not web_fonts:
        css = re.sub(r"@import\s+url\([^;]+;\s*", "", css)
    payload = json.dumps({"state": initial_state(ROOT), "content": content}, ensure_ascii=False, separators=(",", ":"))
    payload = payload.replace("<", "\\u003c").replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")
    # Each original module keeps its own closure. Only the documented exports
    # enter the application closure; private names cannot collide.
    script = "\n".join([
        "globalThis.__BALANCE_EMBED__ = " + payload + ";",
        "(() => {",
        "  const scheduler = (() => {",
        scheduler,
        "    return {" + ", ".join(exported) + "};",
        "  })();",
        "  (async ({" + ", ".join(imported) + "}) => {",
        app,
        "  })(scheduler);",
        "})();",
    ])
    favicon = base64.b64encode((public / "favicon.svg").read_bytes()).decode("ascii")
    html, css_count = re.subn(r'<link\s+rel="stylesheet"\s+href="/styles\.css"\s*>', lambda _: "<style>\n" + css + "\n</style>", html)
    html, js_count = re.subn(r'<script\s+type="module"\s+src="/app\.mjs"\s*>\s*</script>', "", html)
    html = html.replace('href="/favicon.svg"', f'href="data:image/svg+xml;base64,{favicon}"')
    if css_count != 1 or js_count != 1 or "</body>" not in html:
        raise ValueError("Изменился шаблон index.html: обновите точки вставки сборщика.")
    html = html.replace("</body>", "<script>\n" + script_safe(script) + "\n</script>\n</body>")
    output = output.resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(html, encoding="utf-8")
    return output


def main():
    parser = argparse.ArgumentParser(description="Собрать самостоятельную HTML-версию «Свой ритм»")
    parser.add_argument("--output", type=Path, default=ROOT / "dist" / "svoy-ritm.html")
    parser.add_argument("--web-fonts", action="store_true", help="Оставить загрузку Google Fonts (нужен интернет)")
    args = parser.parse_args()
    output = build(args.output, args.web_fonts)
    print(f"Создано: {output} ({output.stat().st_size:,} байт)")
    print("Локальная версия: данные в браузере; обновление Google Sheets и внешний ИИ требуют сервера.")


if __name__ == "__main__":
    main()
