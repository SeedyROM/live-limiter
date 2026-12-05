//! Loudness leveler (slow AGC) and per-band compressor.
//!
//! Both are split into a cheap per-sample `detect` and a control-rate `update` that does the
//! log/exp math, so transcendental functions run once per CONTROL_BLOCK samples instead of
//! per sample.

use crate::biquad::{Biquad, Coeffs};

/// Samples between gain-computer updates. 16 @ 48 kHz = 0.33 ms.
pub const CONTROL_BLOCK: usize = 16;

#[inline(always)]
pub fn db_to_lin(db: f32) -> f32 {
    10f32.powf(db * 0.05)
}

/// One-pole smoothing coefficient for time constant `tau_s` at update rate `rate_hz`.
pub fn coef(tau_s: f32, rate_hz: f32) -> f32 {
    if tau_s <= 0.0 {
        0.0
    } else {
        (-1.0 / (tau_s * rate_hz)).exp()
    }
}

/// Slow loudness rider. Measures K-weighted (ITU BS.1770) loudness over a ~400 ms window and
/// rides gain toward `target_lufs`, faster down than up.
///
/// A second, fast (50 ms) detector does two jobs:
/// * Gate: if the fast level is below the absolute gate, or has dropped more than
///   `REL_GATE_LU` below the slow window, hold gain. Otherwise the slowly decaying tail of the
///   400 ms window after a sound stops reads as "quiet content" and gets boosted (AGC breathing).
/// * Fast cut: if the fast level, after current gain, is more than `FAST_CUT_LU` above target
///   (explosion after quiet dialogue), use a 50 ms attack so the compressors and limiter aren't
///   left absorbing 20+ dB of leftover boost.
const REL_GATE_LU: f32 = 10.0;

/// BS.1770 K-weighting for a stereo pair: +4 dB high shelf @ ~1.5 kHz then RLB high-pass @ ~38 Hz.
#[derive(Clone)]
pub struct KWeight([[Biquad; 2]; 2]);

impl KWeight {
    pub fn new(fs: f32) -> Self {
        let ch = [
            Biquad::new(Coeffs::k_shelf(fs)),
            Biquad::new(Coeffs::k_highpass(fs)),
        ];
        KWeight([ch, ch])
    }
    /// K-weighted power summed over both channels (BS.1770 channel weights are 1.0 for L/R).
    #[inline(always)]
    pub fn power(&mut self, l: f32, r: f32) -> f64 {
        let [[sl, hl], [sr, hr]] = &mut self.0;
        let kl = hl.process(sl.process(l)) as f64;
        let kr = hr.process(sr.process(r)) as f64;
        kl * kl + kr * kr
    }
}

#[inline(always)]
fn power_to_lufs(ms: f64) -> f32 {
    (-0.691 + 10.0 * (ms + 1e-12).log10()) as f32
}

/// Display-only loudness meter: K-weighted power through a one-pole window.
/// 3 s ~= EBU "short-term", 0.4 s ~= "momentary".
#[derive(Clone)]
pub struct LoudnessMeter {
    kw: KWeight,
    ms: f64,
    coef: f64,
}

impl LoudnessMeter {
    pub fn new(fs: f32, window_s: f32) -> Self {
        LoudnessMeter {
            kw: KWeight::new(fs),
            ms: 0.0,
            coef: (-1.0 / (window_s as f64 * fs as f64)).exp(),
        }
    }
    #[inline(always)]
    pub fn push(&mut self, l: f32, r: f32) {
        let p = self.kw.power(l, r);
        self.ms = p + (self.ms - p) * self.coef;
    }
    pub fn lufs(&self) -> f32 {
        power_to_lufs(self.ms)
    }
}
const FAST_CUT_LU: f32 = 8.0;

#[derive(Clone)]
pub struct Leveler {
    kw: KWeight,
    ms: f64,
    ms_coef: f64,
    ms_fast: f64,
    ms_fast_coef: f64,
    pub loudness_fast: f32,
    fast_att: f32,
    pub gain_db: f32,
    pub loudness: f32,
    pub target_lufs: f32,
    pub max_boost_db: f32,
    pub max_cut_db: f32,
    pub gate_lufs: f32,
    att: f32,
    rel: f32,
    ctrl_rate: f32,
}

impl Leveler {
    pub fn new(fs: f32) -> Self {
        let ctrl_rate = fs / CONTROL_BLOCK as f32;
        let mut l = Leveler {
            kw: KWeight::new(fs),
            ms: 0.0,
            ms_coef: (-1.0 / (0.4 * fs as f64)).exp(),
            ms_fast: 0.0,
            ms_fast_coef: (-1.0 / (0.05 * fs as f64)).exp(),
            loudness_fast: -70.0,
            fast_att: coef(0.05, ctrl_rate),
            gain_db: 0.0,
            loudness: -70.0,
            target_lufs: -18.0,
            max_boost_db: 12.0,
            max_cut_db: 12.0,
            gate_lufs: -55.0,
            att: 0.0,
            rel: 0.0,
            ctrl_rate,
        };
        l.set_speed(1.0, 2.0);
        l
    }

    /// Time constants (seconds) for gain going down / coming back up.
    pub fn set_speed(&mut self, attack_s: f32, release_s: f32) {
        self.att = coef(attack_s, self.ctrl_rate);
        self.rel = coef(release_s, self.ctrl_rate);
    }

    #[inline(always)]
    pub fn detect(&mut self, l: f32, r: f32) {
        let p = self.kw.power(l, r);
        self.ms = p + (self.ms - p) * self.ms_coef;
        self.ms_fast = p + (self.ms_fast - p) * self.ms_fast_coef;
    }

    /// Returns the new gain in dB.
    pub fn update(&mut self) -> f32 {
        self.loudness = power_to_lufs(self.ms);
        self.loudness_fast = power_to_lufs(self.ms_fast);
        let fast = self.loudness_fast;
        let open = fast > self.gate_lufs && fast > self.loudness - REL_GATE_LU;
        let blowout = fast + self.gain_db > self.target_lufs + FAST_CUT_LU;
        if open || blowout {
            // during a blowout, aim at the fast level so the cut matches the transient
            let measured = if blowout {
                fast.max(self.loudness)
            } else {
                self.loudness
            };
            let desired = (self.target_lufs - measured).clamp(-self.max_cut_db, self.max_boost_db);
            let k = if desired >= self.gain_db {
                self.rel
            } else if blowout {
                self.fast_att
            } else {
                self.att
            };
            self.gain_db = desired + (self.gain_db - desired) * k;
        }
        self.gain_db
    }
}

/// Feed-forward, soft-knee compressor with RMS detector. Stereo-linked.
#[derive(Clone)]
pub struct BandComp {
    pub threshold_db: f32,
    pub ratio: f32,
    pub knee_db: f32,
    pub makeup_db: f32,
    det: f32,
    det_coef: f32,
    att: f32,
    rel: f32,
    /// Current smoothed gain reduction in dB (<= 0).
    pub gr_db: f32,
    fs: f32,
}

impl BandComp {
    pub fn new(fs: f32) -> Self {
        let mut c = BandComp {
            threshold_db: -20.0,
            ratio: 2.0,
            knee_db: 6.0,
            makeup_db: 0.0,
            det: 0.0,
            det_coef: coef(0.005, fs),
            att: 0.0,
            rel: 0.0,
            gr_db: 0.0,
            fs,
        };
        c.set_times(0.01, 0.15);
        c
    }

    pub fn set_times(&mut self, attack_s: f32, release_s: f32) {
        let rate = self.fs / CONTROL_BLOCK as f32;
        self.att = coef(attack_s, rate);
        self.rel = coef(release_s, rate);
    }

    /// Static gain curve: dB of gain reduction (<= 0) for a detector level in dB.
    pub fn curve(&self, level_db: f32) -> f32 {
        let over = level_db - self.threshold_db;
        let slope = 1.0 / self.ratio - 1.0;
        let k = self.knee_db.max(1e-3);
        if 2.0 * over < -k {
            0.0
        } else if 2.0 * over.abs() <= k {
            slope * (over + k * 0.5).powi(2) / (2.0 * k)
        } else {
            slope * over
        }
    }

    #[inline(always)]
    pub fn detect(&mut self, l: f32, r: f32) {
        let p = 0.5 * (l * l + r * r);
        self.det = p + (self.det - p) * self.det_coef;
    }

    /// Returns total band gain in dB (reduction + makeup).
    pub fn update(&mut self) -> f32 {
        let level = 10.0 * (self.det + 1e-12).log10();
        let target = self.curve(level);
        let k = if target < self.gr_db {
            self.att
        } else {
            self.rel
        };
        self.gr_db = target + (self.gr_db - target) * k;
        self.gr_db + self.makeup_db
    }
}
