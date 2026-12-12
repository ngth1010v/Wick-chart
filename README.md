# WickChart v0.0.0 (beta)

A fast desktop candlestick chart for MetaTrader 5 history. It has WebGL2 rendering, TradingView-style drawing tools, M1 intrabar replay with simulated trading, and custom indicators written in Rust.

```
collector/   Python: downloads M1 bars from the MT5 terminal into binary files
core/        Rust: resampling, indicator framework and built-ins, replay, trade simulator
app/         Tauri 2 (Rust commands) + React/TypeScript UI + WebGL2 renderer
build.bat    builds the single-file WickChart.exe
```

## Requirements

- Windows 10/11 with WebView2 (Windows 11 already includes it).
- The MetaTrader 5 terminal, installed and logged in. The collector talks to it through the `MetaTrader5` Python package.
- To build, you also need: Rust (stable), Node.js 20+, Python 3 with `pip install MetaTrader5 numpy`.

## Build and run

```bat
build.bat            :: produces WickChart.exe in the repo root
```

To develop with hot reload (the collector then runs from `collector/collector.py` with your Python):

```bat
cd app
npm install
npx tauri dev
```

## Data

- Data lives in `%LOCALAPPDATA%\com.wickchart.app\data\`. Each symbol has `SYMBOL.m1` (64-byte records, see `core/src/data.rs`) and `SYMBOL.json` (contract specs).
- Use **Symbols** to download M1 history. The first download walks back one year at a time until the broker has no more data. **Update** appends only the new bars.
- In MT5, set *Tools → Options → Charts → Max bars in chart* to **Unlimited**. Otherwise the terminal caps the history it returns.
- Higher timeframes (M5 … MN1) are built from M1 when you open them.

## Using it

| | |
|---|---|
| Pan / zoom | Drag the chart. Mouse wheel zooms. Drag the time axis to zoom. |
| Price scale | Drag the price axis of any pane (main or indicator) to scale it. Double-click it to go back to auto. |
| Indicator panes | Drag the border above an indicator pane to resize it. Heights are saved. |
| Drawing | Pick a tool on the left, then click the anchor points. Drawings also work in indicator panes (all tools except Long/Short); they stay with that indicator type. Click a drawing to select it, drag it or its handles, and use the floating toolbar for color, width, lock, clone and delete. A new drawing uses the color and width last set on a drawing of the same type. Del deletes the selection. Hold Shift while placing or dragging a point to lock it horizontal or vertical to the previous point (or to move a drawing along one axis). With the magnet on, the crosshair snaps too. Ctrl+Z undoes the last drawing change. Esc cancels. |
| Replay | Click **Replay**, then click a bar. Play/Pause (Space), next M1 (→), next bar (Shift+→). Higher-timeframe bars form M1 by M1. |
| Trading | Only in replay. Market buy/sell with optional SL/TP. Edit SL/TP in the position card. |

Drawings are stored per symbol, and indicators are saved between sessions.

## Custom indicators

See [core/src/indicators/custom/README.md](core/src/indicators/custom/README.md). In short: put a `.rs` file in `core/src/indicators/custom/`, implement the `Indicator` trait, and the running app builds and loads it by itself.

## Known limits (v0.0.0)

- The whole M1 file of the open symbol is held in RAM (about 650 MB for 10M bars).
- Sim PnL uses the tick value saved at download time. Cross-currency pairs drift over long histories.
- When SL and TP both fall inside one M1 bar, the simulator assumes the SL hit first.
- Single chart only.
