use crate::data::Bar;

/// Timeframe. Parsed from MT5-style names: M1, M5, H1, H4, D1, W1, MN1 ...
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tf {
    Min(i64),
    Week,
    Month,
}

impl Tf {
    pub fn parse(s: &str) -> Option<Tf> {
        let n = |p: &str| s.strip_prefix(p)?.parse::<i64>().ok().filter(|n| *n > 0);
        match s {
            "W1" => Some(Tf::Week),
            "MN1" => Some(Tf::Month),
            _ if s.starts_with('M') => n("M").map(Tf::Min),
            _ if s.starts_with('H') => n("H").map(|h| Tf::Min(h * 60)),
            _ if s.starts_with('D') => n("D").map(|d| Tf::Min(d * 1440)),
            _ => None,
        }
    }

    /// Nominal length in seconds (used to extrapolate time beyond the data).
    pub fn seconds(self) -> i64 {
        match self {
            Tf::Min(m) => m * 60,
            Tf::Week => 7 * 86400,
            Tf::Month => 30 * 86400,
        }
    }

    /// Start time of the bucket containing `t`.
    pub fn bucket(self, t: i64) -> i64 {
        match self {
            Tf::Min(m) => t - t.rem_euclid(m * 60),
            Tf::Week => {
                // MT5 weeks start on Sunday. 1970-01-01 was a Thursday.
                let d = t.div_euclid(86400);
                (d - (d + 4).rem_euclid(7)) * 86400
            }
            Tf::Month => {
                let (y, m, _) = civil_from_days(t.div_euclid(86400));
                days_from_civil(y, m, 1) * 86400
            }
        }
    }
}

/// Aggregate M1 bars. Returns (bars, starts) where starts[i] is the M1 index of bar i's first M1 bar.
pub fn resample(m1: &[Bar], tf: Tf) -> (Vec<Bar>, Vec<usize>) {
    let mut bars: Vec<Bar> = Vec::new();
    let mut starts = Vec::new();
    for (i, b) in m1.iter().enumerate() {
        let t = tf.bucket(b.time);
        match bars.last_mut() {
            Some(last) if last.time == t => last.merge(b),
            _ => {
                bars.push(Bar::start(t, b));
                starts.push(i);
            }
        }
    }
    (bars, starts)
}

// Howard Hinnant's civil date algorithms.
pub fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + (m <= 2) as i64, m, d)
}

pub fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = if m > 2 { m - 3 } else { m + 9 };
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_and_bucket() {
        assert_eq!(Tf::parse("H4"), Some(Tf::Min(240)));
        assert_eq!(Tf::parse("MN1"), Some(Tf::Month));
        assert_eq!(Tf::parse("X1"), None);
        // 2024-03-15 13:37:00 UTC (Friday)
        let t = 1710509820;
        assert_eq!(Tf::Min(60).bucket(t), 1710507600); // 13:00
        assert_eq!(Tf::Min(1440).bucket(t), 1710460800); // 2024-03-15
        assert_eq!(Tf::Week.bucket(t), 1710028800); // Sunday 2024-03-10
        assert_eq!(Tf::Month.bucket(t), 1709251200); // 2024-03-01
    }

    #[test]
    fn resample_merges() {
        let b = |time, o, h, l, c| Bar { time, open: o, high: h, low: l, close: c, tick_volume: 1, ..Default::default() };
        let m1 = [b(0, 1., 2., 0.5, 1.5), b(60, 1.5, 3., 1., 2.), b(300, 2., 2., 2., 2.)];
        let (bars, starts) = resample(&m1, Tf::Min(5));
        assert_eq!(starts, vec![0, 2]);
        assert_eq!((bars[0].open, bars[0].high, bars[0].low, bars[0].close, bars[0].tick_volume), (1., 3., 0.5, 2., 2));
    }
}
