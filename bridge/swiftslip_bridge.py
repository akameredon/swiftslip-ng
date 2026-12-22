#!/usr/bin/env python3
"""SwiftSlip LAN ESC/POS bridge (prototype).

Polls the SwiftSlip print queue and sends 58 mm ESC/POS text jobs to a network
printer on TCP port 9100. Uses only the Python standard library.
"""
from __future__ import annotations

import json
import os
import socket
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from textwrap import wrap

API_URL = os.getenv(
    "SWIFTSLIP_API_URL",
    "https://czcyhsczvccqhaibocix.supabase.co/functions/v1/platform-api",
).rstrip("/")
DEVICE_TOKEN = os.getenv("SWIFTSLIP_DEVICE_TOKEN", "").strip()
PRINTER_HOST = os.getenv("SWIFTSLIP_PRINTER_HOST", "").strip()
PRINTER_PORT = int(os.getenv("SWIFTSLIP_PRINTER_PORT", "9100"))
POLL_SECONDS = max(2, int(os.getenv("SWIFTSLIP_POLL_SECONDS", "5")))
STATE_FILE = Path(os.getenv("SWIFTSLIP_STATE_FILE", "swiftslip-printed-jobs.json"))
WIDTH = 32


def api(action: str, **payload):
    body = json.dumps({"action": action, **payload}).encode("utf-8")
    request = urllib.request.Request(
        API_URL,
        data=body,
        headers={
            "Content-Type": "application/json",
            "x-swiftslip-device-token": DEVICE_TOKEN,
        },
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=20) as response:
        result = json.loads(response.read().decode("utf-8"))
    if not result.get("ok"):
        error = result.get("error", {})
        raise RuntimeError(error.get("code", "platform_api_error"))
    return result.get("data", {})


def load_printed() -> list[str]:
    try:
        value = json.loads(STATE_FILE.read_text("utf-8"))
        return [str(x) for x in value][-2000:]
    except (OSError, ValueError, TypeError):
        return []


def save_printed(values: list[str]):
    tmp = STATE_FILE.with_suffix(STATE_FILE.suffix + ".tmp")
    tmp.write_text(json.dumps(values[-2000:]), encoding="utf-8")
    tmp.replace(STATE_FILE)


def clean(value) -> str:
    return " ".join(str(value or "").replace("\x00", "").split())


def escpos_text(value) -> bytes:
    # CP437 is widely supported by ESC/POS printers. Unsupported characters are
    # replaced rather than causing the entire receipt to fail.
    return clean(value).encode("cp437", errors="replace")


def wrapped(value, width=WIDTH):
    text = clean(value)
    return wrap(text, width=width) or [""]


def money(value) -> str:
    try:
        return f"NGN {float(value):,.2f}"
    except (TypeError, ValueError):
        return "NGN 0.00"


def build_receipt(job: dict) -> bytes:
    payload = job.get("payload") or {}
    doc = payload.get("document") or {}
    merchant = payload.get("merchant") or {}
    waybill = doc.get("kind") == "waybill"

    out = bytearray()
    out += b"\x1b@"             # initialize
    out += b"\x1ba\x01"        # center
    out += b"\x1bE\x01"        # bold on
    for line in wrapped(merchant.get("shop_name", "SwiftSlip Shop")):
        out += escpos_text(line) + b"\n"
    out += b"\x1bE\x00"
    if merchant.get("market"):
        for line in wrapped(merchant["market"]):
            out += escpos_text(line) + b"\n"
    if merchant.get("phone"):
        out += escpos_text(merchant["phone"]) + b"\n"
    out += b"\n\x1ba\x00"
    out += b"\x1bE\x01"
    out += escpos_text("WAYBILL" if waybill else "RECEIPT") + b"\n"
    out += b"\x1bE\x00"
    out += escpos_text(f"No: {doc.get('doc_no', '')}") + b"\n"
    out += escpos_text(str(doc.get("issued_at") or doc.get("issued_on") or "")) + b"\n"
    out += b"-" * WIDTH + b"\n"
    if doc.get("customer"):
        out += escpos_text("Customer: " + clean(doc["customer"])) + b"\n"
    details = doc.get("details") or {}
    if waybill:
        for label, key in (("Phone", "phone"), ("Address", "addr"), ("Driver", "driver")):
            if details.get(key):
                for line in wrapped(f"{label}: {details[key]}"):
                    out += escpos_text(line) + b"\n"
    out += b"-" * WIDTH + b"\n"
    for item in doc.get("items") or []:
        name = item.get("n") or item.get("name") or "Item"
        for line in wrapped(name):
            out += escpos_text(line) + b"\n"
        qty = item.get("q", item.get("quantity", 1))
        price = item.get("p", item.get("unit_price", 0))
        try:
            amount = float(qty) * float(price)
        except (TypeError, ValueError):
            amount = 0
        out += escpos_text(f"  {qty} x {money(price)}") + b"\n"
        out += escpos_text(money(amount).rjust(WIDTH)) + b"\n"
    out += b"-" * WIDTH + b"\n"
    out += b"\x1bE\x01"
    out += escpos_text(("TOTAL  " + money(doc.get("total", 0))).rjust(WIDTH)) + b"\n"
    out += b"\x1bE\x00"
    if doc.get("pay_method"):
        out += escpos_text("Payment: " + doc["pay_method"]) + b"\n"
    if doc.get("verify_code"):
        out += escpos_text("Verify: " + str(doc["verify_code"])) + b"\n"
    out += b"\n\x1ba\x01"
    out += escpos_text("Thank you!") + b"\n\n\n"
    out += b"\x1bd\x03"        # feed three lines; no cutter command
    return bytes(out)


def send_to_printer(data: bytes):
    with socket.create_connection((PRINTER_HOST, PRINTER_PORT), timeout=10) as sock:
        sock.settimeout(15)
        sock.sendall(data)


def acknowledge(job_id: str, status: str, message: str = ""):
    return api("bridge_complete", job_id=job_id, status=status, error_message=message[:500])


def main():
    if not DEVICE_TOKEN:
        print("Missing SWIFTSLIP_DEVICE_TOKEN.", file=sys.stderr)
        return 2
    if not PRINTER_HOST:
        print("Missing SWIFTSLIP_PRINTER_HOST (printer LAN IP or hostname).", file=sys.stderr)
        return 2

    printed = load_printed()
    print(f"SwiftSlip bridge ready. Printer {PRINTER_HOST}:{PRINTER_PORT}; polling every {POLL_SECONDS}s.")
    while True:
        try:
            result = api("bridge_poll", limit=3)
            jobs = result.get("jobs") or []
            for job in jobs:
                job_id = str(job.get("id", ""))
                if not job_id:
                    continue
                if job_id in printed:
                    # If the acknowledgement was lost after a successful print,
                    # do not physically print this same job again.
                    acknowledge(job_id, "printed")
                    continue
                try:
                    send_to_printer(build_receipt(job))
                    printed.append(job_id)
                    save_printed(printed)
                    acknowledge(job_id, "printed")
                    print(f"Printed {job_id}")
                except Exception as exc:
                    try:
                        acknowledge(job_id, "failed", str(exc))
                    except Exception as ack_exc:
                        print(f"Could not acknowledge failed job {job_id}: {ack_exc}", file=sys.stderr)
                    print(f"Print failed for {job_id}: {exc}", file=sys.stderr)
            time.sleep(POLL_SECONDS)
        except KeyboardInterrupt:
            print("\nSwiftSlip bridge stopped.")
            return 0
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", errors="replace")[:300]
            print(f"API HTTP {exc.code}: {detail}", file=sys.stderr)
            time.sleep(min(POLL_SECONDS * 2, 30))
        except Exception as exc:
            print(f"Bridge connection error: {exc}", file=sys.stderr)
            time.sleep(min(POLL_SECONDS * 2, 30))


if __name__ == "__main__":
    raise SystemExit(main())
