//! Example custom indicator: Hull Moving Average. Copy this file to start your own.
use crate::data::Bar;
use crate::indicator::*;
use crate::ta::*;

pub fn register(r: &mut Registry) {
    r.add::<HullMa>();
}

#[derive(Clone)]
pub struct HullMa {
    src: Source,
    half: Wma,
    full: Wma,
    smooth: Wma,
}

impl Indicator for HullMa {
    fn meta() -> Meta {
        Meta {
            id: "custom.hma",
            name: "Hull Moving Average",
            overlay: true,
            inputs: vec![
                Input::Int { key: "period", label: "Length", default: 21, min: 2, max: 1000 },
                Input::Source { key: "source", label: "Source", default: Source::Close },
            ],
            outputs: vec![Output { key: "hma", label: "HMA", plot: Plot::Line, color: "#00bcd4" }],
            levels: vec![],
        }
    }

    fn new(p: &Params) -> Self {
        let n = p.int("period");
        HullMa {
            src: p.source("source"),
            half: Wma::new(n / 2),
            full: Wma::new(n),
            smooth: Wma::new((n as f64).sqrt().round() as usize),
        }
    }

    fn next(&mut self, b: &Bar, out: &mut [f64]) {
        let x = self.src.get(b);
        let raw = 2.0 * self.half.next(x) - self.full.next(x);
        out[0] = self.smooth.next(raw);
    }
}
