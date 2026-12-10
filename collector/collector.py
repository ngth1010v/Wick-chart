"""WickChart MT5 data collector.

Usage:
    collector symbols                     -> {"symbols": [...]}
    collector download SYMBOL DATA_DIR    -> JSON lines: {"progress": ...} ... {"done": ...}

Every line on stdout is one JSON object. Errors: {"error": "..."} and exit code 1.

File format (DATA_DIR/SYMBOL.m1): little-endian fixed 64-byte records, sorted by time:
    time i64 (server time, epoch seconds), open/high/low/close f64,
    tick_volume u64, real_volume u64, spread i32, pad i32
Must match `Bar` in core/src/data.rs.
"""
import datetime as dt
import json
import os
import sys
import time

import MetaTrader5 as mt5
import numpy as np

REC = np.dtype([
    ("time", "<i8"), ("open", "<f8"), ("high", "<f8"), ("low", "<f8"), ("close", "<f8"),
    ("tick_volume", "<u8"), ("real_volume", "<u8"), ("spread", "<i4"), ("pad", "<i4"),
])
assert REC.itemsize == 64
YEAR = 365 * 86400
EMPTY_YEARS_STOP = 3  # stop walking back after this many consecutive empty years


def out(**kw):
    print(json.dumps(kw), flush=True)


def fail(msg):
    out(error=msg)
    sys.exit(1)


def utc(ts):
    return dt.datetime.fromtimestamp(max(ts, 0), tz=dt.timezone.utc)


def fetch(sym, start, end):
    """M1 bars with start <= time < end."""
    r = mt5.copy_rates_range(sym, mt5.TIMEFRAME_M1, utc(start), utc(end))
    if r is None or len(r) == 0:
        return np.zeros(0, REC)
    a = np.zeros(len(r), REC)
    for f in ("time", "open", "high", "low", "close", "tick_volume", "real_volume", "spread"):
        a[f] = r[f]
    return a[(a["time"] >= start) & (a["time"] < end)]


def symbols():
    out(symbols=[{"name": s.name, "description": s.description, "path": s.path}
                 for s in (mt5.symbols_get() or [])])


def download(sym, data_dir):
    if not mt5.symbol_select(sym, True):
        fail(f"symbol_select({sym}) failed: {mt5.last_error()}")
    info = mt5.symbol_info(sym)
    os.makedirs(data_dir, exist_ok=True)
    path = os.path.join(data_dir, sym + ".m1")
    end = int(time.time()) + 2 * 86400  # server time can be ahead of UTC

    if os.path.exists(path) and os.path.getsize(path) >= REC.itemsize:
        old = np.fromfile(path, REC)
        last = int(old["time"][-1])  # refetch last bar: it may have been incomplete
        out(progress=f"updating from {utc(last):%Y-%m-%d %H:%M}", bars=len(old))
        new = fetch(sym, last, end)
        data = np.concatenate([old[old["time"] < last], new]) if len(new) else old
    else:
        chunks, total, empty = [], 0, 0
        while empty < EMPTY_YEARS_STOP and end > 0:
            start = end - YEAR
            c = fetch(sym, start, end)
            total += len(c)
            out(progress=f"{utc(start):%Y-%m-%d}", bars=total)
            if len(c):
                chunks.append(c)
                empty = 0
            else:
                empty += 1
            end = start
        if not chunks:
            fail(f"no M1 data for {sym}: {mt5.last_error()}")
        data = np.concatenate(chunks[::-1])

    _, idx = np.unique(data["time"], return_index=True)  # sorts + dedupes
    data = data[idx]
    tmp = path + ".tmp"
    data.tofile(tmp)
    os.replace(tmp, path)  # atomic: never leave a half-written file

    meta = {
        "name": sym,
        "description": info.description,
        "digits": info.digits,
        "point": info.point,
        "contract_size": info.trade_contract_size,
        "tick_size": info.trade_tick_size,
        "tick_value": info.trade_tick_value,
        "currency_profit": info.currency_profit,
        "volume_min": info.volume_min,
        "volume_step": info.volume_step,
    }
    with open(os.path.join(data_dir, sym + ".json"), "w") as f:
        json.dump(meta, f)
    out(done=True, bars=len(data), first=int(data["time"][0]), last=int(data["time"][-1]))


def main(argv):
    if len(argv) < 2 or argv[1] not in ("symbols", "download"):
        fail(__doc__)
    if not mt5.initialize():
        fail(f"MT5 initialize failed (is the terminal installed and logged in?): {mt5.last_error()}")
    try:
        if argv[1] == "symbols":
            symbols()
        elif len(argv) == 4:
            download(argv[2], argv[3])
        else:
            fail(__doc__)
    finally:
        mt5.shutdown()


if __name__ == "__main__":
    main(sys.argv)
