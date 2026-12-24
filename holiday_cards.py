"""홀리데이 카드 명단 관리: 주소록(.xlsx/.csv)에 연도별 답변을 기록한다.

사용법: holiday_cards.py [주소록 파일] [--year 2026] [--sheet 시트이름]
"""
import argparse
import csv
import datetime
import io
import json
import os
import re
import shutil
import sys
import tempfile
import threading
import webbrowser
from contextlib import contextmanager
from copy import copy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import quote

import openpyxl
from openpyxl.styles import Font

HERE = Path(__file__).resolve().parent
FULL_NAMES = ["이름", "성명", "성함", "받는사람", "수신인", "name", "fullname", "displayname", "household"]
FIRST_NAMES = ["firstname", "givenname", "first"]
LAST_NAMES = ["lastname", "surname", "familyname", "last", "성"]
HEADER_HINTS = FULL_NAMES + FIRST_NAMES + LAST_NAMES + ["주소", "address", "전화", "phone", "email", "이메일"]
ADDRESS_HINTS = ["주소", "address", "street", "city", "state", "zip", "postal", "우편번호", "country"]
NOT_POSTAL = ["email", "이메일", "메일주소"]
ADDRESS_LIKE = re.compile(
    r"[가-힣]+(시|도|군|구|읍|면|동|로|길)\s.*\d|\d+\s+\S.*\b(st|street|ave|avenue|rd|road|dr|drive|ln|lane|blvd|way|ct|court|pl|place|cir|circle|pkwy|ter|terrace)\b", re.I)
NAME_LIKE = re.compile(r"[가-힣]{2,5}|[^\W\d_][^\d@:/]{0,40}\s[^\d@:/]{1,40}")
STATUS = re.compile(r"\d{4} (받음|보낼 예정|보냄)")
OWNER = "누구 컨택"  # 화면과 Excel에는 Owner로 표시한다.
FOLLOW_UP = "Follow up"
ROW_NUMBERS = {"번호", "순번", "no", "#"}
VALUES = {"", "예", "아니오"}
FOLLOW_UPS = VALUES | {"핸드아웃"}
FAMILY = "Family"  # 받았는지와 상관없이 항상 보낸다.
OWNERS = {"", "공통", "Wife", "Husband", FAMILY}


class UserError(Exception):
    pass


def is_answer(header):
    return header in (OWNER, FOLLOW_UP) or bool(STATUS.fullmatch(header))


def norm(value):
    return "".join(ch for ch in str(value or "").lower() if ch not in " _-.")


def text(value):
    if value is None:
        return ""
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    if isinstance(value, datetime.datetime):
        return value.date().isoformat()
    return str(value).strip()


def read_csv(path):
    raw = path.read_bytes()
    try:
        content = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        content = raw.decode("cp949")  # 한글 Windows Excel에서 저장한 CSV
    return list(csv.reader(io.StringIO(content, newline="")))


def find(headers, names):
    for name in names:
        for i, header in enumerate(headers):
            if norm(header) == name:
                return i
    return None


def name_columns(headers):
    first, last, full = find(headers, FIRST_NAMES), find(headers, LAST_NAMES), find(headers, FULL_NAMES)
    if first is not None:
        return [c for c in (first, last) if c is not None]
    if full is not None:
        korean_last = last if last is not None and headers[last].strip() == "성" else None
        return [c for c in (korean_last, full) if c is not None]
    return [last if last is not None else 0]


def address_columns(headers):
    return [i for i, h in enumerate(headers) if any(a in norm(h) for a in ADDRESS_HINTS)
            and not any(n in norm(h) for n in NOT_POSTAL) and i not in name_columns(headers)]


# ---------- 다른 모양의 파일에서 이름과 주소 추출 ----------
def read_sheets(path):
    path = Path(path)
    if path.suffix.lower() == ".csv":
        sheets = {path.stem: read_csv(path)}
    else:
        book = openpyxl.load_workbook(path, data_only=True)
        sheets = {ws.title: ws.iter_rows(min_row=1, min_col=1, values_only=True) for ws in book.worksheets}
    result = {}
    for title, rows in sheets.items():
        rows = [[text(v) for v in r] for r in rows]
        width = max((len(r) for r in rows), default=0)
        rows = [r + [""] * (width - len(r)) for r in rows]
        if any(any(r) for r in rows):
            result[title] = rows
    if not result:
        raise UserError("파일에 내용이 없습니다.")
    return result


def guess(rows):
    """제목 행(없으면 -1), 이름 열, 주소 열을 추측한다."""
    def is_header(row):
        return any(norm(c) in HEADER_HINTS for c in row) or len(address_columns(row)) > 1
    header = next((i for i, r in enumerate(rows[:15]) if is_header(r)), -1)
    headers = rows[header] if header >= 0 else [""] * len(rows[0])
    body = [r for r in rows[header + 1:] if any(r)]

    def best(test, skip):
        scores = {c: sum(bool(test(r[c])) for r in body) for c in range(len(headers)) if c not in skip}
        top = max(scores, key=scores.get, default=None)
        return [top] if top is not None and scores[top] else []

    addresses = address_columns(headers) or best(ADDRESS_LIKE.search, [])
    known = find(headers, FULL_NAMES + FIRST_NAMES + LAST_NAMES) is not None
    names = name_columns(headers) if known else best(NAME_LIKE.fullmatch, addresses)
    if header < 0 and addresses and body:
        # '배송지'처럼 모르는 제목이라도, 첫 줄만 주소 모양이 아니면 제목 행으로 본다.
        first = body[0][addresses[0]]
        if first and not ADDRESS_LIKE.search(first):
            header = rows.index(body[0])
    return {"header": header, "names": names, "addresses": [c for c in addresses if c not in names]}


def extract(rows, header, names, addresses):
    """이름과 주소를 뽑고, 연도별 기록과 나머지 열도 함께 가져온다."""
    headers = rows[header] if header >= 0 else [""] * len(rows[0])
    people = []
    for row in rows[header + 1:]:
        name = " ".join(row[c] for c in names if row[c])
        parts = [row[c] for c in addresses if row[c]]
        address = (" " if re.search("[가-힣]", "".join(parts)) else ", ").join(parts)
        if not (name or address):
            continue
        status, other = {}, {}
        for c, h in enumerate(headers):
            if not h or not row[c] or c in names or c in addresses or norm(h) in ROW_NUMBERS:
                continue
            h = re.sub(r"^(\d\d)Y ", r"20\1 ", h)  # 이 사이트에서 받은 Excel의 "26Y 받음"
            if norm(h) == "owner" and row[c] in OWNERS:
                h = OWNER
            valid = is_answer(h) and row[c] in (OWNERS if h == OWNER else FOLLOW_UPS if h == FOLLOW_UP else VALUES)
            (status if valid else other)[h] = row[c]
        person = {"name": name, "address": address, "status": status, "other": other}
        if person not in people:
            people.append(person)
    return people


def write_table(rows, path):
    book = openpyxl.Workbook()
    sheet = book.active
    sheet.title = "주소록"
    for r, row in enumerate(rows, 1):
        for c, value in enumerate(row, 1):
            cell = sheet.cell(r, c)
            cell.value = value or None
            if value:
                cell.data_type = "s"
            if r == 1:
                cell.font = Font(bold=True)
    for column in sheet.columns:
        longest = max(len(str(cell.value or "")) for cell in column)
        sheet.column_dimensions[column[0].column_letter].width = min(60, max(12, longest * 1.6))
    sheet.freeze_panes = "B2"
    book.save(path)


class AddressBook:
    def __init__(self, path, year, sheet=None):
        self.path, self.sheet, self.year = Path(path), sheet, year
        self.columns = {"owner": OWNER, "received": f"{year - 1} 받음", "sent": f"{year - 1} 보냄", "send": f"{year} 보낼 예정",
                        "done": f"{year} 보냄"}
        self.lock = threading.Lock()
        self.backed_up = False
        self.load()

    # ---------- 읽기 ----------
    def load(self):
        self.mtime = self.path.stat().st_mtime_ns
        if self.path.suffix.lower() == ".csv":
            self.grid = read_csv(self.path)
            shown = self.grid
        else:
            self.wb = openpyxl.load_workbook(self.path)
            if self.sheet and self.sheet not in self.wb.sheetnames:
                raise UserError(f"'{self.sheet}' 시트가 없습니다. 있는 시트: {', '.join(self.wb.sheetnames)}")
            self.ws = self.wb[self.sheet] if self.sheet else self.wb.worksheets[0]
            # 수식은 파일에 그대로 두고, 화면에는 계산된 값을 보여준다.
            values = openpyxl.load_workbook(self.path, data_only=True)[self.ws.title]
            shown = [list(r) for r in values.iter_rows(min_row=1, min_col=1, values_only=True)]

        self.rows = [[text(v) for v in r] for r in shown]
        self.header_at = next(
            (i for i, r in enumerate(self.rows[:15]) if any(norm(c) in HEADER_HINTS for c in r)), None)
        if self.header_at is None:
            raise UserError("제목 행을 찾지 못했습니다. '이름'(또는 Name) 열 제목이 있는지 확인해 주세요.")
        self.headers = list(self.rows[self.header_at])

    def name_columns(self):
        return name_columns(self.headers)

    def address_columns(self):
        return address_columns(self.headers)

    def describe(self):
        names, addresses = self.name_columns(), self.address_columns()
        fields = [{"col": i, "label": h, "kind": "name" if i in names else "address" if i in addresses else "other"}
                  for i, h in enumerate(self.headers) if h and not is_answer(h)]
        if not addresses:
            fields.append({"col": -1, "label": "주소", "kind": "address"})  # 저장할 때 열을 새로 만든다.
        years = sorted({h for h in self.headers if STATUS.fullmatch(h)} | set(self.columns.values()) - {OWNER})
        return {"fields": fields, "years": years, "columns": self.columns, "people": self.people()}

    def people(self):
        names, addresses = self.name_columns(), self.address_columns()
        status = {i for i, h in enumerate(self.headers) if is_answer(h)}
        result = []
        for i, row in enumerate(self.rows[self.header_at + 1:], self.header_at + 1):
            row = row + [""] * (len(self.headers) - len(row))
            if not any(v for c, v in enumerate(row) if c not in status):
                continue
            result.append({
                "id": i,
                "name": " ".join(row[c] for c in names if row[c]) or "(이름 없음)",
                "details": [[h, row[c]] for c, h in enumerate(self.headers)
                            if h and row[c] and c not in names and c not in status],
                "missing": [kind for kind, cols in (("name", names), ("address", addresses))
                            if not any(row[c] for c in cols)],
                "status": {self.headers[c]: row[c] for c in status},
            })
        return result

    # ---------- 쓰기 ----------
    @contextmanager
    def writing(self):
        with self.lock:
            if self.path.stat().st_mtime_ns != self.mtime:
                raise UserError("주소록 파일이 다른 곳에서 바뀌었습니다. 새로고침한 뒤 다시 해 주세요.")
            if (self.path.parent / f"~${self.path.name}").exists():
                raise UserError("주소록이 Excel에 열려 있습니다. Excel에서 닫은 뒤 다시 해 주세요.")
            self.backup()
            try:
                yield
                self.save()
            finally:
                self.load()  # 화면과 메모리는 항상 실제 파일 내용을 따른다.

    def column(self, name):
        if name not in self.headers:
            self.headers.append(name)
            self.set_cell(self.header_at, len(self.headers) - 1, name)
        return self.headers.index(name)

    def update(self, row_id, field, value):
        with self.writing():
            if row_id not in {p["id"] for p in self.people()}:
                raise UserError("해당 줄을 찾지 못했습니다. 새로고침해 주세요.")
            self.set_cell(row_id, self.column(self.columns[field]), value)
            self.keep_family(row_id)

    def keep_family(self, row):
        """Owner가 Family이면 보낼 예정은 항상 "예"다."""
        if OWNER not in self.headers:
            return
        col = self.headers.index(OWNER)
        csv = self.path.suffix.lower() == ".csv"
        value = (self.grid[row] + [""] * (col + 1))[col] if csv else self.ws.cell(row + 1, col + 1).value
        if text(value) == FAMILY:
            self.set_cell(row, self.column(self.columns["send"]), "예")

    def add(self, values, answers):
        values = {int(c): str(v).strip() for c, v in values.items() if str(v).strip()}
        allowed = {f["col"]: f["kind"] for f in self.describe()["fields"]}
        if not set(values) <= set(allowed):
            raise UserError("주소록의 열이 바뀌었습니다. 새로고침한 뒤 다시 입력해 주세요.")
        kinds = {allowed[c] for c in values}
        if "name" not in kinds or "address" not in kinds:
            raise UserError("이름과 주소를 입력해 주세요.")
        if (not answers.get("received") and answers.get("owner") != FAMILY) or not answers.get("sent"):
            raise UserError("작년에 받았는지, 작년에 보냈는지를 선택해 주세요.")
        if not answers.get("owner"):
            raise UserError("누구 컨택인지 선택해 주세요.")
        with self.writing():
            row = max(i for i, r in enumerate(self.rows) if any(r)) + 1
            if self.path.suffix.lower() == ".csv":
                self.grid.insert(row, [""] * len(self.headers))
            else:
                self.extend_formatting(row)
            for col, value in values.items():
                self.set_cell(row, self.column("주소") if col == -1 else col, value)
            for field, value in answers.items():
                self.set_cell(row, self.column(self.columns[field]), value)
            self.keep_family(row)

    def fill(self, row_id, values, answers):
        """비어 있는 항목만 채운다. 이미 있는 내용은 덮어쓰지 않는다."""
        values = {int(c): str(v).strip() for c, v in values.items() if str(v).strip()}
        answers = {f: v for f, v in answers.items() if v}
        with self.writing():
            person = next((p for p in self.people() if p["id"] == row_id), None)
            if person is None:
                raise UserError("해당 줄을 찾지 못했습니다. 새로고침해 주세요.")
            empty = {f["col"] for f in self.describe()["fields"] if f["kind"] in person["missing"]}
            if not set(values) <= empty or any(person["status"].get(self.columns[f]) for f in answers):
                raise UserError("이미 채워진 항목이 있습니다. 새로고침한 뒤 다시 해 주세요.")
            for col, value in values.items():
                self.set_cell(row_id, self.column("주소") if col == -1 else col, value)
            for field, value in answers.items():
                self.set_cell(row_id, self.column(self.columns[field]), value)
            self.keep_family(row_id)

    def extend_formatting(self, row):
        """새 줄에 윗줄 서식을 입히고, Excel 표나 필터 범위도 한 줄 늘린다."""
        if row - 1 > self.header_at:
            for cell in self.ws[row]:
                self.ws.cell(row + 1, cell.column)._style = copy(cell._style)
        def grow(ref):
            head, _, tail = ref.partition(":")
            match = re.fullmatch(r"(\$?[A-Z]+\$?)(\d+)", tail)
            return f"{head}:{match[1]}{row + 1}" if match and int(match[2]) == row else ref
        for table in self.ws.tables.values():
            if not table.totalsRowCount:
                table.ref = grow(table.ref)
                if table.autoFilter:
                    table.autoFilter.ref = grow(table.autoFilter.ref)
        if self.ws.auto_filter.ref:
            self.ws.auto_filter.ref = grow(self.ws.auto_filter.ref)

    def set_cell(self, row, col, value):
        if self.path.suffix.lower() == ".csv":
            cells = self.grid[row]
            cells.extend([""] * (col + 1 - len(cells)))
            cells[col] = value
        else:
            cell = self.ws.cell(row + 1, col + 1)
            cell.value = value or None
            if value:
                cell.data_type = "s"  # '='로 시작해도 수식이 아닌 글자로 저장한다.

    def backup(self):
        if not self.backed_up:
            folder = self.path.parent / "backups"
            folder.mkdir(exist_ok=True)
            stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
            shutil.copy2(self.path, folder / f"{self.path.stem}-{stamp}{self.path.suffix}")
            self.backed_up = True

    def save(self):
        # 임시 파일에 먼저 쓴 뒤 교체해, 도중에 꺼져도 원본이 깨지지 않게 한다.
        fd, tmp = tempfile.mkstemp(dir=self.path.parent, prefix=".saving-", suffix=self.path.suffix)
        os.close(fd)
        try:
            if self.path.suffix.lower() == ".csv":
                with open(tmp, "w", encoding="utf-8-sig", newline="") as f:
                    csv.writer(f).writerows(self.grid)
            else:
                self.wb.save(tmp)
            shutil.copymode(self.path, tmp)
            os.replace(tmp, self.path)
        finally:
            if os.path.exists(tmp):
                os.remove(tmp)

    def export(self):
        chosen = {p["id"] for p in self.people() if p["status"].get(self.columns["send"]) == "예" or p["status"].get(OWNER) == FAMILY}
        out = io.StringIO(newline="")
        writer = csv.writer(out)
        writer.writerow(self.headers)
        writer.writerows(r for i, r in enumerate(self.rows) if i in chosen)
        return out.getvalue()


def dispatch(book, path, data=None):
    """화면의 요청을 처리한다. 로컬 서버와 웹 버전(web.js)이 함께 쓴다."""
    if path in ("/api/people", "/export"):
        with book.lock:
            book.load()
            if path == "/export":
                return {"name": f"{book.year} 카드 발송 명단.csv", "text": book.export()}
            return {"year": book.year, "file": book.path.name, **book.describe()}
    answers = data["answers"] if path in ("/api/add", "/api/fill") else {data["field"]: data["value"]}
    if not set(answers) <= set(book.columns) or any(
            v not in (OWNERS if f == "owner" else FOLLOW_UPS if f == "followup" else VALUES) for f, v in answers.items()):
        raise UserError("잘못된 값입니다.")
    if path == "/api/add":
        book.add(data["values"], answers)
    elif path == "/api/fill":
        book.fill(data["id"], data["values"], answers)
    else:
        book.update(data["id"], data["field"], data["value"])
    return True


def make_handler(book):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def reply(self, status, body, kind="application/json; charset=utf-8", extra=None):
            if not isinstance(body, bytes):
                body = json.dumps(body, ensure_ascii=False).encode()
            self.send_response(status)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            for key, value in (extra or {}).items():
                self.send_header(key, value)
            self.end_headers()
            self.wfile.write(body)

        def local(self):
            # 다른 웹사이트가 이 서버를 통해 주소록에 접근하지 못하게 한다.
            port = self.server.server_port
            if self.headers.get("Host") in (f"127.0.0.1:{port}", f"localhost:{port}"):
                return True
            self.reply(403, {"error": "허용되지 않은 접근입니다."})
            return False

        def do_GET(self):
            if not self.local():
                return
            try:
                if self.path == "/":
                    page = (HERE / "index.html").read_text("utf-8").replace('data-mode="web"', 'data-mode="local"', 1)
                    self.reply(200, page.encode(), "text/html; charset=utf-8")
                elif self.path == "/api/people":
                    self.reply(200, dispatch(book, self.path))
                elif self.path == "/export":
                    result = dispatch(book, self.path)
                    self.reply(200, result["text"].encode("utf-8-sig"), "text/csv; charset=utf-8",
                               {"Content-Disposition": f"attachment; filename*=UTF-8''{quote(result['name'])}"})
                else:
                    self.reply(404, {"error": "없는 주소입니다."})
            except Exception as e:
                self.reply(500, {"error": str(e)})

        def do_POST(self):
            if not self.local():
                return
            if self.path not in ("/api/update", "/api/add", "/api/fill") or self.headers.get("Content-Type") != "application/json":
                return self.reply(400, {"error": "잘못된 요청입니다."})
            try:
                data = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
                dispatch(book, self.path, data)
                self.reply(200, {"ok": True})
            except UserError as e:
                self.reply(409, {"error": str(e)})
            except Exception as e:
                self.reply(500, {"error": f"저장하지 못했습니다: {e}"})

    return Handler


def pick_file(given):
    if given:
        path = Path(given).expanduser().resolve()
        if not path.is_file():
            raise UserError(f"파일이 없습니다: {path}")
    else:
        found = sorted(p for p in HERE.iterdir() if p.suffix.lower() in (".xlsx", ".csv")
                       and not p.name.startswith(("~$", ".")))
        if not found:
            raise UserError(f"주소록(.xlsx 또는 .csv)을 이 폴더에 넣어 주세요: {HERE}")
        if len(found) == 1:
            return found[0]
        print("어느 파일이 주소록인가요?")
        for i, p in enumerate(found, 1):
            print(f"  {i}. {p.name}")
        answer = input("번호: ").strip()
        if not answer.isdigit() or not 1 <= int(answer) <= len(found):
            raise UserError("목록에 있는 번호를 입력해 주세요.")
        path = found[int(answer) - 1]
    if path.suffix.lower() not in (".xlsx", ".csv"):
        raise UserError(".xlsx 또는 .csv 파일만 쓸 수 있습니다. Excel에서 .xlsx로 다시 저장해 주세요.")
    return path


def main():
    today = datetime.date.today()
    parser = argparse.ArgumentParser(description="홀리데이 카드 명단 관리")
    parser.add_argument("file", nargs="?")
    # 1~2월은 아직 지난 연말 시즌으로 본다.
    parser.add_argument("--year", type=int, default=today.year - (today.month <= 2))
    parser.add_argument("--sheet")
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--no-browser", action="store_true")
    args = parser.parse_args()
    try:
        book = AddressBook(pick_file(args.file), args.year, args.sheet)
    except UserError as e:
        sys.exit(str(e))
    server = ThreadingHTTPServer(("127.0.0.1", args.port), make_handler(book))
    url = f"http://127.0.0.1:{server.server_port}/"
    print(f"주소록: {book.path.name}\n화면: {url}\n끝내려면 이 창에서 Control+C를 누르세요.", flush=True)
    if not args.no_browser:
        webbrowser.open(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n종료했습니다.")


if __name__ == "__main__":
    main()
