//! Indicator framework. See core/src/indicators/custom/README.md for how to write one.
use crate::data::Bar;
use serde::Serialize;
use std::collections::HashMap;

#[derive(Clone, Copy, Debug, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Source { Open, High, Low, Close, Hl2, Hlc3, Ohlc4, Volume }

impl Source {
    pub const ALL: [Source; 8] = [Source::Open, Source::High, Source::Low, Source::Close, Source::Hl2, Source::Hlc3, Source::Ohlc4, Source::Volume];

    pub fn get(self, b: &Bar) -> f64 {
        match self {
            Source::Open => b.open,
            Source::High => b.high,
            Source::Low => b.low,
            Source::Close => b.close,
            Source::Hl2 => (b.high + b.low) / 2.0,
            Source::Hlc3 => (b.high + b.low + b.close) / 3.0,
            Source::Ohlc4 => (b.open + b.high + b.low + b.close) / 4.0,
            Source::Volume => b.volume(),
        }
    }
}

/// An input shown in the settings dialog. Values travel as f64 (bool = 0/1, source = index in Source::ALL).
#[derive(Clone, Debug, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Input {
    Int { key: &'static str, label: &'static str, default: i64, min: i64, max: i64 },
    Float { key: &'static str, label: &'static str, default: f64, min: f64, max: f64, step: f64 },
    Bool { key: &'static str, label: &'static str, default: bool },
    Source { key: &'static str, label: &'static str, default: Source },
    /// Dropdown. The value is the index of the chosen option.
    Choice { key: &'static str, label: &'static str, default: usize, options: &'static [&'static str] },
}

impl Input {
    pub fn key(&self) -> &'static str {
        match self {
            Input::Int { key, .. } | Input::Float { key, .. } | Input::Bool { key, .. } | Input::Source { key, .. }
            | Input::Choice { key, .. } => key,
        }
    }
    fn default_value(&self) -> f64 {
        match self {
            Input::Int { default, .. } => *default as f64,
            Input::Float { default, .. } => *default,
            Input::Bool { default, .. } => *default as u8 as f64,
            Input::Source { default, .. } => Source::ALL.iter().position(|s| s == default).unwrap() as f64,
            Input::Choice { default, .. } => *default as f64,
        }
    }
    fn clamp(&self, v: f64) -> f64 {
        match self {
            Input::Int { min, max, .. } => v.round().clamp(*min as f64, *max as f64),
            Input::Float { min, max, .. } => v.clamp(*min, *max),
            Input::Bool { .. } => (v != 0.0) as u8 as f64,
            Input::Source { .. } => v.round().clamp(0.0, (Source::ALL.len() - 1) as f64),
            Input::Choice { options, .. } => v.round().clamp(0.0, (options.len() - 1) as f64),
        }
    }
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "lowercase")]
/// Background: any finite value shades that bar's full column (pane height); NaN = no shade.
/// Connected: a line from each finite value straight to the next one, across NaN bars.
/// Hidden: not drawn, only shown in the legend as "label value" (e.g. a running statistic).
pub enum Plot { Line, Histogram, Dots, Connected, Background, Hidden }

#[derive(Clone, Debug, Serialize)]
pub struct Output {
    pub key: &'static str,
    pub label: &'static str,
    pub plot: Plot,
    /// CSS color, e.g. "#2962ff".
    pub color: &'static str,
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum ShapeKind { Line, Box }

/// A free shape in price/time space, drawn in the indicator's pane.
/// Line: from (t0, p0) to (t1, p1). Box: filled rectangle with those corners.
#[derive(Clone, Copy, Debug, Serialize, PartialEq)]
pub struct Shape {
    pub kind: ShapeKind,
    /// Bar times (UTC epoch seconds).
    pub t0: i64,
    pub p0: f64,
    pub t1: i64,
    pub p1: f64,
    /// CSS color. Boxes are filled with it at low opacity.
    pub color: &'static str,
}

#[derive(Clone, Debug, Serialize)]
pub struct Meta {
    /// Unique id, e.g. "sma".
    pub id: &'static str,
    pub name: &'static str,
    /// true = drawn on the price chart, false = own pane below.
    pub overlay: bool,
    pub inputs: Vec<Input>,
    pub outputs: Vec<Output>,
    /// Horizontal guide lines in the pane (e.g. RSI 30/70).
    pub levels: Vec<f64>,
}

/// Validated parameter values (defaults filled in, clamped to the input ranges).
#[derive(Clone, Debug, Default)]
pub struct Params(HashMap<String, f64>);

impl Params {
    pub fn new(meta: &Meta, raw: &HashMap<String, f64>) -> Params {
        Params(meta.inputs.iter().map(|i| {
            let v = raw.get(i.key()).copied().filter(|v| v.is_finite()).unwrap_or_else(|| i.default_value());
            (i.key().to_string(), i.clamp(v))
        }).collect())
    }
    pub fn float(&self, key: &str) -> f64 {
        *self.0.get(key).unwrap_or_else(|| panic!("indicator input '{key}' not declared in meta()"))
    }
    pub fn int(&self, key: &str) -> usize { self.float(key).max(0.0) as usize }
    pub fn bool(&self, key: &str) -> bool { self.float(key) != 0.0 }
    pub fn source(&self, key: &str) -> Source { Source::ALL[self.float(key) as usize] }
    /// Index of the chosen option of a Choice input.
    pub fn choice(&self, key: &str) -> usize { self.int(key) }
    pub fn values(&self) -> &HashMap<String, f64> { &self.0 }
}

/// Implement this to make an indicator.
///
/// `next` is called once per bar, oldest first, and must write one value per output
/// (f64::NAN = nothing drawn). Indicators are streaming by construction, so they can never
/// look ahead, and replay works for free: the engine clones the state to evaluate the
/// still-forming bar. Keep state small (Clone is called on every replay step).
pub trait Indicator: Clone + Send + 'static {
    fn meta() -> Meta;
    fn new(p: &Params) -> Self;
    fn next(&mut self, bar: &Bar, out: &mut [f64]);
    /// Shapes to draw for the bars seen so far (optional). Called after `next`, not per bar.
    fn shapes(&self, _out: &mut Vec<Shape>) {}
}

/// Object-safe wrapper used by the engine.
pub trait DynIndicator: Send {
    fn next(&mut self, bar: &Bar, out: &mut [f64]);
    fn shapes(&self, out: &mut Vec<Shape>);
    fn clone_box(&self) -> Box<dyn DynIndicator>;
}

impl<T: Indicator> DynIndicator for T {
    fn next(&mut self, bar: &Bar, out: &mut [f64]) { Indicator::next(self, bar, out) }
    fn shapes(&self, out: &mut Vec<Shape>) { Indicator::shapes(self, out) }
    fn clone_box(&self) -> Box<dyn DynIndicator> { Box::new(self.clone()) }
}

pub struct Def {
    pub meta: Meta,
    pub make: fn(&Params) -> Box<dyn DynIndicator>,
}

#[derive(Default)]
pub struct Registry(pub Vec<Def>);

impl Registry {
    pub fn add<T: Indicator>(&mut self) {
        let meta = T::meta();
        assert!(self.get(meta.id).is_none(), "duplicate indicator id '{}'", meta.id);
        self.0.push(Def { meta, make: |p| Box::new(T::new(p)) });
    }
    pub fn get(&self, id: &str) -> Option<&Def> {
        self.0.iter().find(|d| d.meta.id == id)
    }
}
