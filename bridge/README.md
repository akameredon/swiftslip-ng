# SwiftSlip LAN Printer Bridge (prototype)

This is the first working transport adapter for network ESC/POS receipt printers. It runs on a Windows, macOS or Linux computer that can reach both the internet and the printer on the same local network.

## Supported in this prototype

- Network ESC/POS printers reachable by TCP (default port 9100).
- 58 mm receipt layout.
- Secure queue polling with a per-printer device token.
- Print acknowledgements and a local printed-job cache to reduce duplicate physical prints after a lost acknowledgement.

## Not supported yet

- Automatic discovery of every printer model.
- Bluetooth Classic, BLE, USB, AirPrint or vendor-specific drivers.
- Direct printer discovery from iPhone Safari.
- Hardware validation against SwiftSlip's palm-sized custom printer.

## Setup

1. Open `https://swiftslip-ng.vercel.app/printer/` while signed in to SwiftSlip Touch or Keypad.
2. Register a bridge and copy its one-time device token. Store it privately; never paste it into a public issue or commit it to GitHub.
3. On a computer on the same LAN as the printer, install Python 3.10 or later.
4. Set these environment variables:

### macOS / Linux

```sh
export SWIFTSLIP_DEVICE_TOKEN="PASTE_DEVICE_TOKEN_HERE"
export SWIFTSLIP_PRINTER_HOST="192.168.1.50"
export SWIFTSLIP_PRINTER_PORT="9100"
python3 swiftslip_bridge.py
```

### Windows PowerShell

```powershell
$env:SWIFTSLIP_DEVICE_TOKEN="PASTE_DEVICE_TOKEN_HERE"
$env:SWIFTSLIP_PRINTER_HOST="192.168.1.50"
$env:SWIFTSLIP_PRINTER_PORT="9100"
py .\swiftslip_bridge.py
```

Replace the sample host with the printer's actual LAN address. Keep the printer and bridge computer on a trusted network. The bridge uses TCP printing and does not encrypt traffic on the local printer link.

## How it works

1. Bridge authenticates with its device token.
2. It polls the shared SwiftSlip queue.
3. The server atomically assigns jobs to this bridge.
4. The bridge renders the stored receipt into 58 mm ESC/POS text and sends it to TCP port 9100.
5. It acknowledges `printed` or `failed`.
6. Stale jobs are recovered by the server after 90 seconds, up to five automatic attempts.

A successful socket write means the printer accepted the bytes; it is not independent proof that paper physically emerged. Test with the actual printer and paper before relying on it for customers.
