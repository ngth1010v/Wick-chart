use bytemuck::{Pod, Zeroable};
use serde::{Deserialize, Serialize};
use std::{fs, io, path::Path};

/// One bar. Layout must match the 64-byte record written by collector/collector.py.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Pod, Zeroable)]
pub struct Bar {
    pub time: i64,
    pub open: f64,
    pub high: f64,
    pub low: f64,
    pub close: f64,
    pub tick_volume: u64,
    pub real_volume: u64,
    pub spread: i32,
    pub _pad: i32,
}

impl Bar {
    /// Real volume when the broker provides it, tick volume otherwise.
    pub fn volume(&self) -> f64 {
        if self.real_volume > 0 { self.real_volume as f64 } else { self.tick_volume as f64 }
    }

    /// Start a new aggregated bar from `b`, stamped with bucket time `t`.
    pub fn start(t: i64, b: &Bar) -> Bar {
        Bar { time: t, ..*b }
    }

    /// Merge the next (later) bar into this aggregate.
    pub fn merge(&mut self, b: &Bar) {
        self.high = self.high.max(b.high);
        self.low = self.low.min(b.low);
        self.close = b.close;
        self.tick_volume += b.tick_volume;
        self.real_volume += b.real_volume;
        self.spread = b.spread;
    }
}

pub fn load_m1(path: &Path) -> io::Result<Vec<Bar>> {
    let bytes = fs::read(path)?;
    if bytes.len() % std::mem::size_of::<Bar>() != 0 {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "corrupt .m1 file (size not a multiple of 64)"));
    }
    Ok(bytemuck::pod_collect_to_vec(&bytes))
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct SymbolMeta {
    pub name: String,
    pub description: String,
    pub digits: u32,
    pub point: f64,
    pub contract_size: f64,
    pub tick_size: f64,
    pub tick_value: f64,
    pub currency_profit: String,
    pub volume_min: f64,
    pub volume_step: f64,
}

pub fn load_meta(path: &Path) -> io::Result<SymbolMeta> {
    serde_json::from_slice(&fs::read(path)?).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
}
