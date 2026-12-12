//! Chart engine: one symbol, one timeframe, indicators, replay and sim trading.
use crate::data::{Bar, SymbolMeta};
use crate::indicator::{DynIndicator, Params, Registry, Shape};
use crate::sim::{Side, Sim};
use crate::tf::{resample, Tf};
use serde::Serialize;
use std::collections::HashMap;

struct Ind {
    id: u32,
    def: usize,
    params: Params,
    nout: usize,
    /// Row-major values for every closed bar: values[bar * nout + k].
    values: Vec<f64>,
    /// Shapes after every closed bar.
    shapes: Vec<Shape>,
    /// Panic message of the last compute.
    error: Option<String>,
    /// Streaming state after `state_at` closed bars (for the forming replay bar).
    state: Box<dyn DynIndicator>,
    state_at: usize,
}

#[derive(Clone, Serialize)]
pub struct IndInfo {
    pub id: u32,
    pub def: &'static str,
    pub params: HashMap<String, f64>,
    pub error: Option<String>,
}

#[derive(Serialize)]
pub struct IndShapes {
    pub id: u32,
    pub shapes: Vec<Shape>,
}

#[derive(Serialize)]
pub struct View {
    /// Number of bars currently visible (shrinks in replay).
    pub len: usize,
    /// Time of the last revealed M1 bar while replaying.
    pub replay_time: Option<i64>,
    pub replay_end: bool,
    pub bid: f64,
    pub ask: f64,
    pub sim: Option<Sim>,
}

pub struct Engine {
    pub reg: Registry,
    pub meta: SymbolMeta,
    m1: Vec<Bar>,
    tf: Tf,
    /// Resampled bars; empty when tf == M1 (m1 is used directly).
    bars: Vec<Bar>,
    starts: Vec<usize>,
    inds: Vec<Ind>,
    next_id: u32,
    /// Replay cursor: number of M1 bars revealed.
    replay: Option<usize>,
    sim: Option<Sim>,
}

impl Engine {
    pub fn new(reg: Registry, meta: SymbolMeta, m1: Vec<Bar>, tf: Tf) -> Engine {
        let mut e = Engine { reg, meta, m1, tf: Tf::Min(1), bars: vec![], starts: vec![], inds: vec![], next_id: 1, replay: None, sim: None };
        e.set_tf(tf);
        e
    }

    /// Switch symbol, keeping timeframe and indicators.
    pub fn load(&mut self, meta: SymbolMeta, m1: Vec<Bar>) {
        (self.meta, self.m1) = (meta, m1);
        self.replay_stop();
        self.set_tf(self.tf);
    }

    fn is_m1(&self) -> bool { self.tf == Tf::Min(1) }
    fn closed(&self) -> &[Bar] { if self.is_m1() { &self.m1 } else { &self.bars } }
    fn start_of(&self, i: usize) -> usize { if self.is_m1() { i } else { self.starts[i] } }
    /// M1 index where closed bar i ends (exclusive).
    fn end_of(&self, i: usize) -> usize {
        if i + 1 < self.closed().len() { self.start_of(i + 1) } else { self.m1.len() }
    }
    /// Index of the bar containing M1 bar j.
    fn bar_of_m1(&self, j: usize) -> usize {
        if self.is_m1() { j } else { self.starts.partition_point(|&s| s <= j) - 1 }
    }

    pub fn tf(&self) -> Tf { self.tf }

    pub fn set_tf(&mut self, tf: Tf) {
        self.tf = tf;
        (self.bars, self.starts) = if tf == Tf::Min(1) { (vec![], vec![]) } else { resample(&self.m1, tf) };
        for i in 0..self.inds.len() { self.compute(i); }
    }

    pub fn len(&self) -> usize {
        match self.replay {
            None => self.closed().len(),
            Some(0) => 0,
            Some(c) => self.bar_of_m1(c - 1) + 1,
        }
    }

    /// True when bar i is the replay bar that is still forming.
    fn is_partial(&self, i: usize) -> bool {
        matches!(self.replay, Some(c) if i + 1 == self.len() && c < self.end_of(i))
    }

    pub fn bar(&self, i: usize) -> Bar {
        let b = self.closed()[i];
        if !self.is_partial(i) { return b; }
        let c = self.replay.unwrap();
        let s = self.start_of(i);
        self.m1[s + 1..c].iter().fold(Bar::start(b.time, &self.m1[s]), |mut acc, x| { acc.merge(x); acc })
    }

    /// Bar times (epoch seconds as u32, valid until 2106) of the whole series, ignoring replay. Used for drawing coordinates.
    pub fn times(&self) -> Vec<u32> {
        self.closed().iter().map(|b| b.time.clamp(0, u32::MAX as i64) as u32).collect()
    }

    // ---------------------------------------------------------------- indicators

    fn compute(&mut self, i: usize) {
        let def = &self.reg.0[self.inds[i].def];
        let nout = def.meta.outputs.len();
        let mut state = (def.make)(&self.inds[i].params);
        let fresh = state.clone_box();
        let closed = if self.tf == Tf::Min(1) { &self.m1 } else { &self.bars };
        let mut values = vec![f64::NAN; closed.len() * nout];
        for (k, b) in closed.iter().enumerate() {
            state.next(b, &mut values[k * nout..(k + 1) * nout]);
        }
        let mut shapes = vec![];
        state.shapes(&mut shapes);
        let error = state.error().map(str::to_string);
        let ind = &mut self.inds[i];
        ind.error = error;
        (ind.nout, ind.values, ind.shapes, ind.state, ind.state_at) = (nout, values, shapes, fresh, 0);
    }

    /// Swap in a new set of indicators (hot reload) and recompute. Keeps replay and trades.
    /// Active indicators are matched by id; those no longer defined are removed.
    pub fn set_registry(&mut self, reg: Registry) {
        let old = std::mem::replace(&mut self.reg, reg);
        self.inds.retain_mut(|x| {
            let Some(def) = self.reg.0.iter().position(|d| d.meta.id == old.0[x.def].meta.id) else { return false };
            x.def = def;
            x.params = Params::new(&self.reg.0[def].meta, x.params.values());
            true
        });
        for i in 0..self.inds.len() { self.compute(i); }
    }

    pub fn add_indicator(&mut self, def_id: &str, raw: &HashMap<String, f64>) -> Result<u32, String> {
        let def = self.reg.0.iter().position(|d| d.meta.id == def_id).ok_or(format!("unknown indicator '{def_id}'"))?;
        let params = Params::new(&self.reg.0[def].meta, raw);
        let id = self.next_id;
        self.next_id += 1;
        let state = (self.reg.0[def].make)(&params);
        self.inds.push(Ind { id, def, params, nout: 0, values: vec![], shapes: vec![], error: None, state, state_at: 0 });
        self.compute(self.inds.len() - 1);
        Ok(id)
    }

    pub fn update_indicator(&mut self, id: u32, raw: &HashMap<String, f64>) -> Result<(), String> {
        let i = self.inds.iter().position(|x| x.id == id).ok_or("no such indicator")?;
        self.inds[i].params = Params::new(&self.reg.0[self.inds[i].def].meta, raw);
        self.compute(i);
        Ok(())
    }

    pub fn remove_indicator(&mut self, id: u32) {
        self.inds.retain(|x| x.id != id);
    }

    pub fn indicators(&self) -> Vec<IndInfo> {
        self.inds.iter().map(|x| IndInfo { id: x.id, def: self.reg.0[x.def].meta.id, params: x.params.values().clone(), error: x.error.clone() }).collect()
    }

    /// Move indicator i's streaming state to "after `n` closed bars".
    fn advance(&mut self, i: usize, n: usize) {
        let closed = if self.tf == Tf::Min(1) { &self.m1 } else { &self.bars };
        let ind = &mut self.inds[i];
        if ind.state_at > n {
            ind.state = (self.reg.0[ind.def].make)(&ind.params);
            ind.state_at = 0;
        }
        let mut scratch = vec![f64::NAN; ind.nout];
        for b in &closed[ind.state_at..n] {
            ind.state.next(b, &mut scratch);
        }
        ind.state_at = n;
    }

    /// Values of indicator i on the forming replay bar `bar_i`.
    fn partial_values(&mut self, i: usize, bar_i: usize) -> Vec<f64> {
        let partial = self.bar(bar_i);
        self.advance(i, bar_i);
        let mut out = vec![f64::NAN; self.inds[i].nout];
        self.inds[i].state.clone_box().next(&partial, &mut out);
        out
    }

    /// Shapes of every indicator that touch the time span of bars from..to, as seen at the
    /// visible bars (replay included).
    pub fn shapes(&mut self, from: usize, to: usize) -> Vec<IndShapes> {
        let len = self.len();
        let (from, to) = (from.min(len), to.min(len));
        if from >= to { return vec![]; }
        let (ta, tb) = (self.closed()[from].time, self.closed()[to - 1].time);
        let partial = self.is_partial(len - 1);
        let mut res = vec![];
        for i in 0..self.inds.len() {
            let mut all = vec![];
            if self.replay.is_none() {
                all.extend_from_slice(&self.inds[i].shapes);
            } else if partial {
                let b = self.bar(len - 1);
                self.advance(i, len - 1);
                let mut st = self.inds[i].state.clone_box();
                st.next(&b, &mut vec![f64::NAN; self.inds[i].nout]);
                st.shapes(&mut all);
            } else {
                self.advance(i, len);
                self.inds[i].state.shapes(&mut all);
            }
            all.retain(|s| s.t0.max(s.t1) >= ta && s.t0.min(s.t1) <= tb);
            res.push(IndShapes { id: self.inds[i].id, shapes: all });
        }
        res
    }

    /// Columnar window for the renderer, as f64s:
    /// [len, from, count, ncols, then ncols columns of `count` values]
    /// Columns: time, open, high, low, close, volume, then every indicator output in order.
    pub fn window(&mut self, from: usize, to: usize) -> Vec<f64> {
        let len = self.len();
        let (from, to) = (from.min(len), to.min(len));
        let n = to - from;
        let ncols = 6 + self.inds.iter().map(|x| x.nout).sum::<usize>();
        let mut out = Vec::with_capacity(4 + ncols * n);
        out.extend([len as f64, from as f64, n as f64, ncols as f64]);
        let bars: Vec<Bar> = (from..to).map(|i| self.bar(i)).collect();
        out.extend(bars.iter().map(|b| b.time as f64));
        out.extend(bars.iter().map(|b| b.open));
        out.extend(bars.iter().map(|b| b.high));
        out.extend(bars.iter().map(|b| b.low));
        out.extend(bars.iter().map(|b| b.close));
        out.extend(bars.iter().map(|b| b.volume()));
        let last_partial = n > 0 && self.is_partial(to - 1);
        for i in 0..self.inds.len() {
            let tail = if last_partial { Some(self.partial_values(i, to - 1)) } else { None };
            let ind = &self.inds[i];
            for k in 0..ind.nout {
                out.extend((from..to).map(|b| match &tail {
                    Some(t) if b == to - 1 => t[k],
                    _ => ind.values[b * ind.nout + k],
                }));
            }
        }
        out
    }

    // ---------------------------------------------------------------- replay + sim

    pub fn view(&self) -> View {
        let cur = match self.replay {
            Some(c) if c > 0 => Some(self.m1[c - 1]),
            Some(_) => None,
            None => self.m1.last().copied(),
        };
        let bid = cur.map_or(f64::NAN, |b| b.close);
        View {
            len: self.len(),
            replay_time: self.replay.and_then(|c| c.checked_sub(1)).map(|j| self.m1[j].time),
            replay_end: self.replay == Some(self.m1.len()),
            bid,
            ask: bid + cur.map_or(0.0, |b| b.spread as f64 * self.meta.point),
            sim: self.sim.clone(),
        }
    }

    /// Start replay with bar `i` as the last fully visible bar.
    pub fn replay_start(&mut self, i: usize, balance: f64) {
        let i = i.min(self.closed().len().saturating_sub(1));
        self.replay = Some(self.end_of(i));
        self.sim = Some(Sim::new(&self.meta, balance));
    }

    pub fn replay_stop(&mut self) {
        self.replay = None;
        self.sim = None;
    }

    /// Reveal `n` more M1 bars.
    pub fn replay_step(&mut self, n: usize) {
        let Some(c) = self.replay else { return };
        let target = (c + n).min(self.m1.len());
        if let Some(sim) = &mut self.sim {
            for b in &self.m1[c..target] { sim.on_bar(b); }
        }
        self.replay = Some(target);
    }

    /// Complete the forming bar, or reveal the next whole bar.
    pub fn replay_step_bar(&mut self) {
        let Some(c) = self.replay else { return };
        if c >= self.m1.len() { return; }
        let k = self.bar_of_m1(c); // first bar with unrevealed M1 data
        self.replay_step(self.end_of(k) - c);
    }

    fn current_bar(&self) -> Result<Bar, String> {
        match self.replay {
            Some(c) if c > 0 => Ok(self.m1[c - 1]),
            _ => Err("trading works only in replay".into()),
        }
    }

    pub fn order(&mut self, side: Side, lots: f64, sl: Option<f64>, tp: Option<f64>) -> Result<(), String> {
        let b = self.current_bar()?;
        self.sim.as_mut().ok_or("no sim")?.open(side, lots, sl, tp, &b)
    }

    pub fn modify(&mut self, id: u32, sl: Option<f64>, tp: Option<f64>) -> Result<(), String> {
        let b = self.current_bar()?;
        self.sim.as_mut().ok_or("no sim")?.modify(id, sl, tp, &b)
    }

    pub fn close(&mut self, id: u32) -> Result<(), String> {
        let b = self.current_bar()?;
        self.sim.as_mut().ok_or("no sim")?.close(id, &b);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::indicator::{Input, Meta, Output, Plot};
    use crate::indicators::registry;

    fn m1(n: usize) -> Vec<Bar> {
        (0..n).map(|i| {
            let p = 1.0 + i as f64 * 0.001;
            Bar { time: i as i64 * 60, open: p, high: p + 0.0005, low: p - 0.0005, close: p + 0.0002, tick_volume: 1, ..Default::default() }
        }).collect()
    }

    #[test]
    fn replay_partial_bar_and_indicator_match_closed() {
        let mut e = Engine::new(registry(), SymbolMeta::default(), m1(100), Tf::Min(5));
        let id = e.add_indicator("ema", &HashMap::from([("period".into(), 3.0)])).unwrap();
        assert_eq!(e.len(), 20);
        let full = e.window(0, 20);

        e.replay_start(9, 1000.0); // bars 0..=9 visible
        assert_eq!(e.len(), 10);
        e.replay_step(2); // bar 10 has 2 of 5 M1 bars
        assert_eq!(e.len(), 11);
        let b = e.bar(10);
        assert_eq!((b.open, b.close), (e.m1[50].open, e.m1[51].close));

        e.replay_step_bar(); // complete bar 10
        assert_eq!(e.len(), 11);
        let w = e.window(0, 11);
        // ema column = col 6; once bar 10 is complete it must equal the non-replay value
        let col = |w: &[f64], c: usize, i: usize| w[4 + c * w[2] as usize + i];
        assert_eq!(col(&w, 6, 10), col(&full, 6, 10));

        e.replay_step(1); // bar 11 forming with a single M1 bar
        let w = e.window(0, 12);
        assert!(col(&w, 6, 11).is_finite());
        e.remove_indicator(id);
        e.replay_stop();
        assert_eq!(e.len(), 20);
    }

    #[derive(Clone)]
    struct Two(bool);
    impl crate::indicator::Indicator for Two {
        fn meta() -> Meta {
            let out = |key| Output { key, label: key, plot: Plot::Line, color: "#fff" };
            Meta { id: "ema", name: "t", overlay: true, inputs: vec![Input::Bool { key: "boom", label: "", default: false }],
                   outputs: vec![out("a"), out("b")], levels: vec![] }
        }
        fn new(p: &Params) -> Self { Two(p.bool("boom")) }
        fn next(&mut self, _: &Bar, out: &mut [f64]) {
            assert!(!self.0, "boom");
            out.fill(7.0);
        }
    }

    #[test]
    fn hot_reload_keeps_replay_and_survives_panics() {
        let mut e = Engine::new(registry(), SymbolMeta::default(), m1(100), Tf::Min(5));
        e.add_indicator("sma", &HashMap::new()).unwrap();
        let id = e.add_indicator("ema", &HashMap::new()).unwrap();
        e.replay_start(9, 1000.0);
        e.replay_step(2);

        let mut reg = Registry::default();
        reg.add::<Two>();
        e.set_registry(reg); // "sma" is gone, "ema" now has 2 outputs and other inputs
        let infos = e.indicators();
        assert_eq!((infos.len(), infos[0].id, infos[0].params.len()), (1, id, 1));
        assert_eq!((e.len(), e.view().sim.is_some()), (11, true));
        let w = e.window(0, 11);
        assert_eq!((w[3], *w.last().unwrap()), (8.0, 7.0));

        e.update_indicator(id, &HashMap::from([("boom".into(), 1.0)])).unwrap();
        assert_eq!(e.indicators()[0].error.as_deref(), Some("boom"));
        assert!(e.window(0, 11).last().unwrap().is_nan());
    }

    #[test]
    fn replay_survives_timeframe_switch() {
        let mut e = Engine::new(registry(), SymbolMeta::default(), m1(100), Tf::Min(5));
        e.replay_start(9, 1000.0);
        e.replay_step(2); // 52 M1 bars revealed
        let t = e.view().replay_time;
        e.set_tf(Tf::Min(1));
        assert_eq!((e.len(), e.view().replay_time), (52, t));
        e.set_tf(Tf::Min(15)); // bars of 15 M1: 3 closed + 1 forming with 7
        assert_eq!(e.len(), 4);
        assert_eq!(e.bar(3).close, e.m1[51].close);
        assert!(e.view().sim.is_some());
    }
}
