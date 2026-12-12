//! Built-in indicators. Custom ones go in ./custom/ (picked up automatically by build.rs).
use crate::data::Bar;
use crate::indicator::*;
use crate::ta::*;

const NAN: f64 = f64::NAN;

pub fn registry() -> Registry {
    let mut r = Registry::default();
    r.add::<SmaInd>();
    r.add::<EmaInd>();
    r.add::<Bollinger>();
    r.add::<Vwap>();
    r.add::<Donchian>();
    r.add::<Volume>();
    r.add::<Rsi>();
    r.add::<Macd>();
    r.add::<Atr>();
    r.add::<Stoch>();
    custom::register(&mut r);
    r
}

/// `registry()`, with a panic (e.g. a duplicate id) turned into an error. Exported so the app can
/// hot load this crate as a DLL.
#[no_mangle]
pub fn wick_registry() -> Result<Registry, String> {
    catch(registry)
}

/// Must match between the app and a hot loaded DLL before `wick_registry` may be called.
#[no_mangle]
pub extern "C" fn wick_abi() -> u64 {
    env!("WICK_ABI").parse().unwrap()
}

mod custom {
    include!(concat!(env!("OUT_DIR"), "/custom_indicators.rs"));
}

fn period(default: i64) -> Input {
    Input::Int { key: "period", label: "Length", default, min: 1, max: 5000 }
}
fn source() -> Input {
    Input::Source { key: "source", label: "Source", default: Source::Close }
}
fn line(key: &'static str, label: &'static str, color: &'static str) -> Output {
    Output { key, label, plot: Plot::Line, color }
}

#[derive(Clone)]
pub struct SmaInd { src: Source, ma: Sma }
impl Indicator for SmaInd {
    fn meta() -> Meta {
        Meta { id: "sma", name: "Moving Average (SMA)", overlay: true, inputs: vec![period(20), source()],
               outputs: vec![line("ma", "MA", "#2962ff")], levels: vec![] }
    }
    fn new(p: &Params) -> Self { SmaInd { src: p.source("source"), ma: Sma::new(p.int("period")) } }
    fn next(&mut self, b: &Bar, out: &mut [f64]) { out[0] = self.ma.next(self.src.get(b)); }
}

#[derive(Clone)]
pub struct EmaInd { src: Source, ma: Ema }
impl Indicator for EmaInd {
    fn meta() -> Meta {
        Meta { id: "ema", name: "Moving Average Exponential (EMA)", overlay: true, inputs: vec![period(50), source()],
               outputs: vec![line("ma", "EMA", "#ff9800")], levels: vec![] }
    }
    fn new(p: &Params) -> Self { EmaInd { src: p.source("source"), ma: Ema::new(p.int("period")) } }
    fn next(&mut self, b: &Bar, out: &mut [f64]) { out[0] = self.ma.next(self.src.get(b)); }
}

#[derive(Clone)]
pub struct Bollinger { src: Source, mult: f64, ma: Sma, sd: Stdev }
impl Indicator for Bollinger {
    fn meta() -> Meta {
        Meta { id: "bb", name: "Bollinger Bands", overlay: true,
               inputs: vec![period(20), source(), Input::Float { key: "mult", label: "StdDev", default: 2.0, min: 0.1, max: 10.0, step: 0.1 }],
               outputs: vec![line("basis", "Basis", "#ff6d00"), line("upper", "Upper", "#2962ff"), line("lower", "Lower", "#2962ff")],
               levels: vec![] }
    }
    fn new(p: &Params) -> Self {
        let n = p.int("period");
        Bollinger { src: p.source("source"), mult: p.float("mult"), ma: Sma::new(n), sd: Stdev::new(n) }
    }
    fn next(&mut self, b: &Bar, out: &mut [f64]) {
        let x = self.src.get(b);
        let (m, s) = (self.ma.next(x), self.sd.next(x));
        out[0] = m;
        out[1] = m + self.mult * s;
        out[2] = m - self.mult * s;
    }
}

/// Session VWAP, reset at each day boundary (server time).
#[derive(Clone)]
pub struct Vwap { day: i64, pv: f64, v: f64 }
impl Indicator for Vwap {
    fn meta() -> Meta {
        Meta { id: "vwap", name: "VWAP (daily)", overlay: true, inputs: vec![],
               outputs: vec![line("vwap", "VWAP", "#e91e63")], levels: vec![] }
    }
    fn new(_: &Params) -> Self { Vwap { day: i64::MIN, pv: 0.0, v: 0.0 } }
    fn next(&mut self, b: &Bar, out: &mut [f64]) {
        let day = b.time.div_euclid(86400);
        if day != self.day { self.day = day; self.pv = 0.0; self.v = 0.0; }
        let vol = b.volume().max(1.0);
        self.pv += Source::Hlc3.get(b) * vol;
        self.v += vol;
        out[0] = self.pv / self.v;
    }
}

#[derive(Clone)]
pub struct Donchian { hi: Highest, lo: Lowest }
impl Indicator for Donchian {
    fn meta() -> Meta {
        Meta { id: "donchian", name: "Donchian Channels", overlay: true, inputs: vec![period(20)],
               outputs: vec![line("upper", "Upper", "#2962ff"), line("basis", "Basis", "#ff6d00"), line("lower", "Lower", "#2962ff")],
               levels: vec![] }
    }
    fn new(p: &Params) -> Self { Donchian { hi: Highest::new(p.int("period")), lo: Lowest::new(p.int("period")) } }
    fn next(&mut self, b: &Bar, out: &mut [f64]) {
        let (h, l) = (self.hi.next(b.high), self.lo.next(b.low));
        out[0] = h;
        out[1] = (h + l) / 2.0;
        out[2] = l;
    }
}

#[derive(Clone)]
pub struct Volume { ma: Sma }
impl Indicator for Volume {
    fn meta() -> Meta {
        Meta { id: "volume", name: "Volume", overlay: false, inputs: vec![period(20)],
               outputs: vec![Output { key: "vol", label: "Volume", plot: Plot::Histogram, color: "#5d606b" },
                             line("ma", "MA", "#2962ff")],
               levels: vec![] }
    }
    fn new(p: &Params) -> Self { Volume { ma: Sma::new(p.int("period")) } }
    fn next(&mut self, b: &Bar, out: &mut [f64]) {
        out[0] = b.volume();
        out[1] = self.ma.next(out[0]);
    }
}

#[derive(Clone)]
pub struct Rsi { src: Source, prev: f64, up: Ema, down: Ema }
impl Indicator for Rsi {
    fn meta() -> Meta {
        Meta { id: "rsi", name: "Relative Strength Index", overlay: false, inputs: vec![period(14), source()],
               outputs: vec![line("rsi", "RSI", "#7e57c2")], levels: vec![70.0, 50.0, 30.0] }
    }
    fn new(p: &Params) -> Self {
        let n = p.int("period");
        Rsi { src: p.source("source"), prev: NAN, up: Ema::rma(n), down: Ema::rma(n) }
    }
    fn next(&mut self, b: &Bar, out: &mut [f64]) {
        let x = self.src.get(b);
        let ch = x - self.prev;
        self.prev = x;
        if ch.is_nan() { out[0] = NAN; return; }
        let (u, d) = (self.up.next(ch.max(0.0)), self.down.next((-ch).max(0.0)));
        out[0] = if d == 0.0 { 100.0 } else { 100.0 - 100.0 / (1.0 + u / d) };
    }
}

#[derive(Clone)]
pub struct Macd { src: Source, fast: Ema, slow: Ema, signal: Ema }
impl Indicator for Macd {
    fn meta() -> Meta {
        let int = |key, label, default| Input::Int { key, label, default, min: 1, max: 1000 };
        Meta { id: "macd", name: "MACD", overlay: false,
               inputs: vec![int("fast", "Fast length", 12), int("slow", "Slow length", 26), int("signal", "Signal length", 9), source()],
               outputs: vec![Output { key: "hist", label: "Histogram", plot: Plot::Histogram, color: "#26a69a" },
                             line("macd", "MACD", "#2962ff"), line("signal", "Signal", "#ff6d00")],
               levels: vec![0.0] }
    }
    fn new(p: &Params) -> Self {
        Macd { src: p.source("source"), fast: Ema::new(p.int("fast")), slow: Ema::new(p.int("slow")), signal: Ema::new(p.int("signal")) }
    }
    fn next(&mut self, b: &Bar, out: &mut [f64]) {
        let x = self.src.get(b);
        let m = self.fast.next(x) - self.slow.next(x);
        let s = self.signal.next(m);
        out[0] = m - s;
        out[1] = m;
        out[2] = s;
    }
}

#[derive(Clone)]
pub struct Atr { tr: TrueRange, ma: Ema }
impl Indicator for Atr {
    fn meta() -> Meta {
        Meta { id: "atr", name: "Average True Range", overlay: false, inputs: vec![period(14)],
               outputs: vec![line("atr", "ATR", "#b71c1c")], levels: vec![] }
    }
    fn new(p: &Params) -> Self { Atr { tr: TrueRange::default(), ma: Ema::rma(p.int("period")) } }
    fn next(&mut self, b: &Bar, out: &mut [f64]) { out[0] = self.ma.next(self.tr.next(b.high, b.low, b.close)); }
}

#[derive(Clone)]
pub struct Stoch { hi: Highest, lo: Lowest, k_smooth: Sma, d: Sma }
impl Indicator for Stoch {
    fn meta() -> Meta {
        let int = |key, label, default| Input::Int { key, label, default, min: 1, max: 1000 };
        Meta { id: "stoch", name: "Stochastic", overlay: false,
               inputs: vec![int("k", "%K length", 14), int("smooth", "%K smoothing", 3), int("d", "%D smoothing", 3)],
               outputs: vec![line("k", "%K", "#2962ff"), line("d", "%D", "#ff6d00")], levels: vec![80.0, 20.0] }
    }
    fn new(p: &Params) -> Self {
        Stoch { hi: Highest::new(p.int("k")), lo: Lowest::new(p.int("k")), k_smooth: Sma::new(p.int("smooth")), d: Sma::new(p.int("d")) }
    }
    fn next(&mut self, b: &Bar, out: &mut [f64]) {
        let (h, l) = (self.hi.next(b.high), self.lo.next(b.low));
        let raw = if h > l { 100.0 * (b.close - l) / (h - l) } else { NAN };
        out[0] = self.k_smooth.next(raw);
        out[1] = self.d.next(out[0]);
    }
}
