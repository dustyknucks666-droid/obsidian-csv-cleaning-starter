"""Synthetic statement PDFs for the OBSIDIAN Catch-up tests (standard library only, fictional data).

python make_pdfs.py <outdir>
  small-statement.pdf    2 rows, every balance check passes
  blocked-statement.pdf  same layout, printed closing balance is wrong, so the converter must block it
  large-1.pdf .. large-3.pdf   80 pages, 3,360 rows each, every balance check passes
"""
import sys
from pathlib import Path

X = {"Date": 44, "Description": 155, "Amount": 355, "Balance": 480}
ROWS_PER_PAGE = 42


def esc(value):
    return value.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")


def money(cents):
    sign = "-" if cents < 0 else ""
    return f"{sign}{abs(cents) // 100}.{abs(cents) % 100:02d}"


def write_pdf(path, pages):
    objects = []

    def add(body):
        objects.append(body)
        return len(objects)

    add("<< /Type /Catalog /Pages 2 0 R >>")
    add("PLACEHOLDER")
    add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
    page_ids = []
    for lines in pages:
        ops = []
        y = 728
        for line in lines:
            for x, value in line:
                if value:
                    ops.append(f"BT /F1 11 Tf {x} {y} Td ({esc(value)}) Tj ET")
            y -= 15
        stream = "\n".join(ops)
        content_id = add(f"<< /Length {len(stream)} >>\nstream\n{stream}\nendstream")
        page_ids.append(add(f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 780] /Contents {content_id} 0 R /Resources << /Font << /F1 3 0 R >> >> >>"))
    objects[1] = "<< /Type /Pages /Kids [" + " ".join(f"{i} 0 R" for i in page_ids) + f"] /Count {len(page_ids)} >>"
    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for number, body in enumerate(objects, 1):
        offsets.append(len(out))
        out += f"{number} 0 obj\n{body}\nendobj\n".encode("latin-1")
    xref = len(out)
    out += f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode()
    for offset in offsets:
        out += f"{offset:010d} 00000 n \n".encode()
    out += f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    Path(path).write_bytes(bytes(out))


def statement(path, rows, opening_cents, wrong_closing=False, label=""):
    header = [(X["Date"], "Date"), (X["Description"], "Description"), (X["Amount"], "Amount"), (X["Balance"], "Balance")]
    balance = opening_cents
    lines_per_page = [rows[i:i + ROWS_PER_PAGE] for i in range(0, len(rows), ROWS_PER_PAGE)]
    pages = []
    for index, chunk in enumerate(lines_per_page):
        lines = []
        if index == 0:
            lines.append([(44, f"Opening balance {money(opening_cents)}")])
        lines.append(header)
        for date, description, amount in chunk:
            balance += amount
            lines.append([(X["Date"], date), (X["Description"], description), (X["Amount"], money(amount)), (X["Balance"], money(balance))])
        if index == len(lines_per_page) - 1:
            printed = balance + (100 if wrong_closing else 0)
            lines.append([(44, f"Closing balance {money(printed)}")])
        lines.append([(44, f"Page {index + 1} of {len(lines_per_page)}")])
        pages.append(lines)
    write_pdf(path, pages)
    return len(pages)


def synthetic_rows(count, seed):
    state = seed
    rows = []
    for n in range(count):
        state = (state * 1103515245 + 12345) & 0x7FFFFFFF
        cents = 200 + (state >> 8) % 9000
        amount = cents if state % 5 == 0 else -cents
        day = 1 + n // 10
        month, dom = 1 + (day - 1) // 28, 1 + (day - 1) % 28
        rows.append((f"2026-{month:02d}-{dom:02d}", f"Demo item {n % 97}", amount))
    return rows


if __name__ == "__main__":
    out = Path(sys.argv[1])
    out.mkdir(parents=True, exist_ok=True)
    small = [("2026-01-04", "Demo fare", -425), ("2026-01-05", "Demo refund", 1250)]
    statement(out / "small-statement.pdf", small, 10000)
    statement(out / "blocked-statement.pdf", small, 10000, wrong_closing=True)
    for number in (1, 2, 3):
        pages = statement(out / f"large-{number}.pdf", synthetic_rows(80 * ROWS_PER_PAGE, number * 7919), 500000)
        print(f"large-{number}.pdf pages={pages} bytes={(out / f'large-{number}.pdf').stat().st_size}")
