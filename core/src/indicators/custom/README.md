# Custom indicators

Drop a `.rs` file in this folder. A running `WickChart.exe` notices it, builds it in the background and loads it within seconds. The chart, the replay and open positions stay as they are. Edits and deletions work the same way, and so do changes to `ta.rs` and the built-ins.

- The exe must have been built on this machine, with the source still in the same place.
- Build errors and panics show up in the app. The previous version stays loaded when a build fails.
- Changes to the framework or the app itself (`indicator.rs`, `engine.rs`, the UI) still need `build.bat`.

`core/build.rs` picks up every file here. There is no list to edit.

Each file must define `pub fn register(r: &mut Registry)`. That function calls `r.add::<YourType>()` for each indicator in the file.
Start by copying `hull_ma.rs`.

Private indicators you do not want to push go in `core/src/indicators/private/` instead. That folder is gitignored and works the same way.

## The `Indicator` trait (`core/src/indicator.rs`)

```rust
pub trait Indicator: Clone + Send + 'static {
    fn meta() -> Meta;                              // name, inputs, outputs, pane
    fn new(p: &Params) -> Self;                     // build from user settings
    fn next(&mut self, bar: &Bar, out: &mut [f64]); // called once per bar, oldest first
}
```

- `Meta.id`: must be unique. Prefix your own ids with `custom.`.
- `Meta.overlay`: `true` draws on the price chart. `false` draws in a new pane below the chart.
- `Meta.inputs`: generates the settings dialog. Read the values in `new` with `p.int("key")`, `p.float(..)`, `p.bool(..)`, `p.source(..)` and `p.choice(..)` (index of the option picked in an `Input::Choice` dropdown).
- `Meta.outputs`: one entry per plotted series. `Plot::Connected` draws straight segments from one finite value to the next, across NaN bars. `Plot::Background` shades the whole bar column (any finite value) and does not affect the price scale. `Plot::Hidden` is not drawn and only shows "label value" in the legend. `next` must write exactly one value per output, in the same order. Write `f64::NAN` for "nothing on this bar".
- `Meta.levels`: horizontal guide lines, for example `vec![70.0, 30.0]`.
- `shapes` (optional trait method): push `Shape`s (a line, or a filled box) in price/time space for the bars seen so far. The engine calls it after the last visible bar, so in replay it only shows what was known then. An indicator that only draws shapes can have no outputs.
- `Bar`: has `time` (UTC, epoch seconds), `open`, `high`, `low`, `close`, `tick_volume`, `real_volume` and `spread`. `volume()` returns the volume to use.

## Rules

- The indicator is **streaming**. It sees one bar at a time and can never look ahead, so it is safe in replay.
- During replay, the engine clones your struct to evaluate the bar that is still forming. Keep the state small, and keep the clone cheap.
- Building blocks are in `crate::ta`: `Sma`, `Ema` (`Ema::rma` for Wilder smoothing), `Wma`, `Stdev`, `Highest`, `Lowest`, `TrueRange` and `Window`.
- If you can test it, add a `#[cfg(test)]` test and run `cargo test -p wick_core`.
