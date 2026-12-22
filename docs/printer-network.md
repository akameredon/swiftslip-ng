# SwiftSlip Printer Network

## Current prototype

The shared Core now stores printer devices and print jobs. The Supabase `platform-api` supports:
- Register/list/revoke printer bridges.
- Queue a stored receipt using an idempotency key.
- Bridge polling, atomic job claiming, heartbeat and completion acknowledgement.
- Recovery of jobs whose bridge stopped responding.

The setup page is `/printer/`. The first bridge implementation is `bridge/swiftslip_bridge.py`.

## First transport: LAN ESC/POS

The Python prototype runs on a Windows, macOS or Linux computer with network access to a printer that accepts raw ESC/POS over TCP (default port 9100). It is intentionally the first test adapter, not a claim of universal printer support.

## Required test sequence

1. Register a bridge from the printer setup page and securely copy its token.
2. Configure the bridge with its token and the printer's LAN address.
3. Queue a test receipt from Touch or Keypad.
4. Confirm the bridge claims exactly one job.
5. Confirm the printer physically produces the expected 58 mm receipt.
6. Confirm the bridge acknowledges `printed` and the server records completion.
7. Disconnect the bridge during a job; verify stale-job recovery.
8. Retry a failed job and verify that duplicate API submissions do not create duplicate queue records.
9. Test the same job after an acknowledgement network failure; the bridge's local printed-job cache should prevent a second physical print.

## Known limitations

- TCP port 9100 is not supported by every printer.
- No automatic LAN discovery yet; configure the printer host manually.
- Bluetooth Classic, BLE, USB, AirPrint and vendor SDK adapters are not implemented by this prototype.
- iPhone browser limitations mean a native iOS companion may be needed for Bluetooth and USB device discovery.
- A successful TCP write confirms bytes were accepted by the printer socket, not independent proof that paper physically emerged.
- No cross-system design can guarantee exactly-once physical printing if power is lost at the exact moment paper is produced but before the bridge can persist its local acknowledgement. The local job cache reduces this risk.

## Universal printer direction

The bridge API remains transport-neutral. Add dedicated adapters for ESC/POS over LAN, USB, Bluetooth Classic, BLE, AirPrint and vendor protocols only after each adapter has been tested against real devices. Maintain a capability registry and a tested-model matrix. Do not promise "any printer" until that matrix supports the claim.
