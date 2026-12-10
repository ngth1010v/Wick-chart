//! Streaming building blocks for indicators. Each returns f64::NAN until it has enough data.
use std::collections::VecDeque;

const NAN: f64 = f64::NAN;

/// Fixed-size window of the last `n` values.
#[derive(Clone, Debug)]
pub struct Window { n: usize, buf: VecDeque<f64> }

impl Window {
    pub fn new(n: usize) -> Self { Window { n: n.max(1), buf: VecDeque::with_capacity(n.max(1) + 1) } }
    /// Push a value; returns the value that fell out, if any.
    pub fn push(&mut self, x: f64) -> Option<f64> {
        self.buf.push_back(x);
        if self.buf.len() > self.n { self.buf.pop_front() } else { None }
    }
    pub fn full(&self) -> bool { self.buf.len() == self.n }
    pub fn iter(&self) -> impl DoubleEndedIterator<Item = &f64> { self.buf.iter() }
    pub fn len(&self) -> usize { self.buf.len() }
}

#[derive(Clone, Debug)]
pub struct Sma { w: Window, sum: f64 }
impl Sma {
    pub fn new(n: usize) -> Self { Sma { w: Window::new(n), sum: 0.0 } }
    pub fn next(&mut self, x: f64) -> f64 {
        if x.is_nan() { return NAN; }
        self.sum += x;
        if let Some(old) = self.w.push(x) { self.sum -= old; }
        if self.w.full() { self.sum / self.w.n as f64 } else { NAN }
    }
}

/// Exponential moving average with smoothing `alpha`. Seeded with the SMA of the first `n` values.
#[derive(Clone, Debug)]
pub struct Ema { alpha: f64, seed: Sma, v: f64 }
impl Ema {
    pub fn new(n: usize) -> Self { Self::with_alpha(n, 2.0 / (n.max(1) as f64 + 1.0)) }
    /// Wilder's smoothing (RMA), used by RSI and ATR.
    pub fn rma(n: usize) -> Self { Self::with_alpha(n, 1.0 / n.max(1) as f64) }
    fn with_alpha(n: usize, alpha: f64) -> Self { Ema { alpha, seed: Sma::new(n), v: NAN } }
    pub fn next(&mut self, x: f64) -> f64 {
        if x.is_nan() { return self.v; }
        self.v = if self.v.is_nan() { self.seed.next(x) } else { self.v + self.alpha * (x - self.v) };
        self.v
    }
}

#[derive(Clone, Debug)]
pub struct Wma { w: Window }
impl Wma {
    pub fn new(n: usize) -> Self { Wma { w: Window::new(n) } }
    pub fn next(&mut self, x: f64) -> f64 {
        if x.is_nan() { return NAN; }
        self.w.push(x);
        if !self.w.full() { return NAN; }
        // ponytail: O(n) per bar, fine for typical periods; keep running sums if n gets huge
        let (mut num, mut den) = (0.0, 0.0);
        for (i, v) in self.w.iter().enumerate() {
            let k = (i + 1) as f64;
            num += v * k;
            den += k;
        }
        num / den
    }
}

/// Population standard deviation over the last `n` values.
#[derive(Clone, Debug)]
pub struct Stdev { w: Window, sum: f64, sum2: f64 }
impl Stdev {
    pub fn new(n: usize) -> Self { Stdev { w: Window::new(n), sum: 0.0, sum2: 0.0 } }
    pub fn next(&mut self, x: f64) -> f64 {
        if x.is_nan() { return NAN; }
        self.sum += x;
        self.sum2 += x * x;
        if let Some(o) = self.w.push(x) { self.sum -= o; self.sum2 -= o * o; }
        if !self.w.full() { return NAN; }
        let n = self.w.n as f64;
        let mean = self.sum / n;
        (self.sum2 / n - mean * mean).max(0.0).sqrt()
    }
}

#[derive(Clone, Debug)]
pub struct Highest { w: Window }
impl Highest {
    pub fn new(n: usize) -> Self { Highest { w: Window::new(n) } }
    pub fn next(&mut self, x: f64) -> f64 {
        self.w.push(x);
        if self.w.full() { self.w.iter().copied().fold(f64::MIN, f64::max) } else { NAN }
    }
}

#[derive(Clone, Debug)]
pub struct Lowest { w: Window }
impl Lowest {
    pub fn new(n: usize) -> Self { Lowest { w: Window::new(n) } }
    pub fn next(&mut self, x: f64) -> f64 {
        self.w.push(x);
        if self.w.full() { self.w.iter().copied().fold(f64::MAX, f64::min) } else { NAN }
    }
}

/// True range; needs the previous close.
#[derive(Clone, Debug, Default)]
pub struct TrueRange { prev_close: Option<f64> }
impl TrueRange {
    pub fn next(&mut self, high: f64, low: f64, close: f64) -> f64 {
        let tr = match self.prev_close {
            Some(pc) => (high - low).max((high - pc).abs()).max((low - pc).abs()),
            None => high - low,
        };
        self.prev_close = Some(close);
        tr
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn basics() {
        let mut s = Sma::new(3);
        let v: Vec<f64> = [1., 2., 3., 4.].iter().map(|x| s.next(*x)).collect();
        assert!(v[1].is_nan());
        assert_eq!(&v[2..], &[2., 3.]);
        let mut e = Ema::new(3);
        let v: Vec<f64> = [1., 2., 3., 4.].iter().map(|x| e.next(*x)).collect();
        assert_eq!(&v[2..], &[2., 3.]); // seed 2, then 2 + 0.5*(4-2)
        let mut sd = Stdev::new(2);
        sd.next(1.);
        assert_eq!(sd.next(3.), 1.);
        let mut h = Highest::new(2);
        h.next(5.);
        h.next(1.);
        assert_eq!(h.next(2.), 2.);
    }
}
