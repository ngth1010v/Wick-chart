//! Simulated trading for replay. Bars are bid prices; ask = bid + spread * point.
use crate::data::{Bar, SymbolMeta};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Side { Buy, Sell }

impl Side {
    fn dir(self) -> f64 { if self == Side::Buy { 1.0 } else { -1.0 } }
}

#[derive(Clone, Debug, Serialize)]
pub struct Position {
    pub id: u32,
    pub side: Side,
    pub lots: f64,
    pub entry: f64,
    pub entry_time: i64,
    pub sl: Option<f64>,
    pub tp: Option<f64>,
    pub pnl: f64,
}

#[derive(Clone, Debug, Serialize)]
pub struct Trade {
    pub id: u32,
    pub side: Side,
    pub lots: f64,
    pub entry: f64,
    pub entry_time: i64,
    pub exit: f64,
    pub exit_time: i64,
    pub pnl: f64,
    pub reason: &'static str,
}

#[derive(Clone, Debug, Serialize)]
pub struct Sim {
    pub start_balance: f64,
    pub balance: f64,
    pub equity: f64,
    pub positions: Vec<Position>,
    pub history: Vec<Trade>,
    next_id: u32,
    #[serde(skip)]
    point: f64,
    /// Account-currency value of a 1.0 price move for 1 lot.
    // ponytail: uses the tick_value at download time; cross-currency pairs drift over history.
    #[serde(skip)]
    value_per_price: f64,
}

impl Sim {
    pub fn new(meta: &SymbolMeta, balance: f64) -> Sim {
        let vpp = if meta.tick_size > 0.0 { meta.tick_value / meta.tick_size } else { meta.contract_size };
        Sim { start_balance: balance, balance, equity: balance, positions: vec![], history: vec![], next_id: 1, point: meta.point, value_per_price: vpp }
    }

    fn spread(&self, b: &Bar) -> f64 { b.spread as f64 * self.point }

    fn pnl(&self, side: Side, lots: f64, entry: f64, exit: f64) -> f64 {
        side.dir() * (exit - entry) * self.value_per_price * lots
    }

    /// Market order at the close of `b` (the current price).
    pub fn open(&mut self, side: Side, lots: f64, sl: Option<f64>, tp: Option<f64>, b: &Bar) -> Result<(), String> {
        if !(lots > 0.0) { return Err("lots must be > 0".into()); }
        let entry = if side == Side::Buy { b.close + self.spread(b) } else { b.close };
        check_levels(side, entry, sl, tp)?;
        let id = self.next_id;
        self.next_id += 1;
        self.positions.push(Position { id, side, lots, entry, entry_time: b.time, sl, tp, pnl: 0.0 });
        self.mark(b);
        Ok(())
    }

    pub fn modify(&mut self, id: u32, sl: Option<f64>, tp: Option<f64>, b: &Bar) -> Result<(), String> {
        let exit_now = |side| if side == Side::Buy { b.close } else { b.close + self.spread(b) };
        let p = self.positions.iter().find(|p| p.id == id).ok_or("no such position")?;
        check_levels(p.side, exit_now(p.side), sl, tp)?;
        let p = self.positions.iter_mut().find(|p| p.id == id).unwrap();
        p.sl = sl;
        p.tp = tp;
        Ok(())
    }

    pub fn close(&mut self, id: u32, b: &Bar) {
        if let Some(p) = self.positions.iter().find(|p| p.id == id) {
            let exit = if p.side == Side::Buy { b.close } else { b.close + self.spread(b) };
            self.settle(id, exit, b.time, "manual");
        }
        self.mark(b);
    }

    /// Process one newly revealed M1 bar: SL/TP hits, then floating PnL.
    pub fn on_bar(&mut self, b: &Bar) {
        let s = self.spread(b);
        let mut hits = vec![];
        for p in &self.positions {
            // Prices the position closes at: bid for buys, ask for sells.
            let (open, high, low) = if p.side == Side::Buy { (b.open, b.high, b.low) } else { (b.open + s, b.high + s, b.low + s) };
            let (sl_hit, tp_hit) = match p.side {
                Side::Buy => (p.sl.is_some_and(|sl| low <= sl), p.tp.is_some_and(|tp| high >= tp)),
                Side::Sell => (p.sl.is_some_and(|sl| high >= sl), p.tp.is_some_and(|tp| low <= tp)),
            };
            // Both inside one M1 bar: assume the worst (SL). A gap fills at the open.
            if sl_hit {
                let sl = p.sl.unwrap();
                let exit = if p.side == Side::Buy { sl.min(open) } else { sl.max(open) };
                hits.push((p.id, exit, "sl"));
            } else if tp_hit {
                let tp = p.tp.unwrap();
                let exit = if p.side == Side::Buy { tp.max(open) } else { tp.min(open) };
                hits.push((p.id, exit, "tp"));
            }
        }
        for (id, exit, reason) in hits {
            self.settle(id, exit, b.time, reason);
        }
        self.mark(b);
    }

    fn settle(&mut self, id: u32, exit: f64, time: i64, reason: &'static str) {
        let i = self.positions.iter().position(|p| p.id == id).unwrap();
        let p = self.positions.remove(i);
        let pnl = self.pnl(p.side, p.lots, p.entry, exit);
        self.balance += pnl;
        self.history.push(Trade { id, side: p.side, lots: p.lots, entry: p.entry, entry_time: p.entry_time, exit, exit_time: time, pnl, reason });
    }

    /// Update floating PnL and equity at the close of `b`.
    fn mark(&mut self, b: &Bar) {
        let s = self.spread(b);
        let vpp = self.value_per_price;
        for p in &mut self.positions {
            let exit = if p.side == Side::Buy { b.close } else { b.close + s };
            p.pnl = p.side.dir() * (exit - p.entry) * vpp * p.lots;
        }
        self.equity = self.balance + self.positions.iter().map(|p| p.pnl).sum::<f64>();
    }
}

fn check_levels(side: Side, price: f64, sl: Option<f64>, tp: Option<f64>) -> Result<(), String> {
    let d = side.dir();
    if sl.is_some_and(|sl| (price - sl) * d <= 0.0) { return Err(format!("SL must be {} price", if d > 0.0 { "below" } else { "above" })); }
    if tp.is_some_and(|tp| (tp - price) * d <= 0.0) { return Err(format!("TP must be {} price", if d > 0.0 { "above" } else { "below" })); }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sl_tp_and_pnl() {
        let meta = SymbolMeta { point: 0.00001, tick_size: 0.00001, tick_value: 1.0, ..Default::default() };
        let mut sim = Sim::new(&meta, 10_000.0);
        let bar = |o: f64, h: f64, l: f64, c: f64| Bar { open: o, high: h, low: l, close: c, spread: 10, ..Default::default() };
        // Buy at ask 1.10010, TP 1.10110 = +100 ticks * $1 = $100
        sim.open(Side::Buy, 1.0, Some(1.09900), Some(1.10110), &bar(1.1, 1.1, 1.1, 1.1)).unwrap();
        assert!(sim.open(Side::Buy, 1.0, Some(1.2), None, &bar(1.1, 1.1, 1.1, 1.1)).is_err());
        sim.on_bar(&bar(1.1005, 1.1020, 1.1000, 1.1015));
        assert!(sim.positions.is_empty());
        assert_eq!(sim.history[0].reason, "tp");
        assert!((sim.balance - 10_100.0).abs() < 1e-6, "{}", sim.balance);
        // Sell at bid 1.1, SL 1.1005 on ask: ask high 1.1006 hits -> loss 50 ticks
        sim.open(Side::Sell, 1.0, Some(1.1005), None, &bar(1.1, 1.1, 1.1, 1.1)).unwrap();
        sim.on_bar(&bar(1.0990, 1.1005, 1.0980, 1.0990));
        assert!((sim.balance - 10_050.0).abs() < 1e-6, "{}", sim.balance);
    }
}
