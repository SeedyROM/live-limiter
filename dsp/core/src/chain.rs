//! The full processing chain:
//!
//!   rumble HPF -> dialogue presence EQ -> loudness leveler -> 4-band compressor
//!   -> drive (+ any positive output gain) -> true-peak lookahead limiter -> output trim (negative only)
//!
//! Output gain above 0 dB is pushed *into* the limiter, so the ceiling always holds and turning it
//! up can't clip; the cost is more limiting (watch the limiter meter). Below 0 dB it's a clean trim.
//!
//! One `intensity` macro (0..1) maps to every stage so the UI can be a single knob.

use crate::biquad::{Biquad, Coeffs};
use crate::crossover::Crossover4;
use crate::dynamics::{db_to_lin, BandComp, Leveler, LoudnessMeter, CONTROL_BLOCK};
use crate::limiter::Limiter;

pub const LOOKAHEAD_MS: f32 = 5.0;
/// Band edges: low (booms, LFE) | body (voice fundamentals, warmth) | presence (intelligibility) | air.
/// Keeping voice body in its own band means bass hits don't duck it, which is what made dialogue thin.
pub const XOVER: [f32; 3] = [120.0, 1000.0, 5000.0];
const BANDS: usize = 4;

#[repr(u32)]
#[derive(Clone, Copy, Debug)]
pub enum Param {
    Bypass = 0,
    /// 0 = gentle, 0.5 = movie night, 1 = wall of sound.
    Intensity = 1,
    /// Output gain, dB, -30..+12. Positive = more drive into the limiter, negative = trim after it.
    OutputDb = 2,
    /// Limiter true-peak ceiling, dBTP, -12..-0.1.
    CeilingDb = 3,
    /// Presence boost for dialogue, dB.
    DialogDb = 4,
}

impl Param {
    pub fn from_u32(v: u32) -> Option<Param> {
        Some(match v {
            0 => Param::Bypass,
            1 => Param::Intensity,
            2 => Param::OutputDb,
            3 => Param::CeilingDb,
            4 => Param::DialogDb,
            _ => return None,
        })
    }
}

#[repr(u32)]
#[derive(Clone, Copy, Debug)]
pub enum Meter {
    LevelerGainDb = 0,
    /// Band gain reduction: < 120 Hz
    LowGrDb = 1,
    /// 120 Hz - 1 kHz
    LowMidGrDb = 2,
    /// 1 - 5 kHz
    HighMidGrDb = 3,
    /// > 5 kHz
    HighGrDb = 4,
    LimiterGrDb = 5,
    InputLufs = 6,
    /// Short-term (3 s) loudness of what leaves the chain. Also measured in bypass, for A/B.
    OutputLufs = 7,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Params {
    pub bypass: bool,
    pub intensity: f32,
    pub output_db: f32,
    pub ceiling_db: f32,
    pub dialog_db: f32,
}

impl Default for Params {
    fn default() -> Self {
        Params {
            bypass: false,
            intensity: 0.5,
            output_db: 0.0,
            ceiling_db: -1.0,
            dialog_db: 2.0,
        }
    }
}

/// Linear gain ramped across one control block to avoid zipper noise.
#[derive(Clone, Copy)]
struct Ramp {
    cur: f32,
    inc: f32,
}

impl Ramp {
    fn new() -> Self {
        Ramp { cur: 1.0, inc: 0.0 }
    }
    fn target(&mut self, t: f32) {
        self.inc = (t - self.cur) / CONTROL_BLOCK as f32;
    }
    #[inline(always)]
    fn next(&mut self) -> f32 {
        self.cur += self.inc;
        self.cur
    }
}

pub struct Chain {
    fs: f32,
    params: Params,
    hpf: [Biquad; 2],
    presence: [Biquad; 2],
    leveler: Leveler,
    xover: [Crossover4; 2],
    comps: [BandComp; BANDS],
    limiter: Limiter,
    drive: f32,
    out_gain: f32,
    out_meter: LoudnessMeter,
    /// Dry signal delayed by exactly `latency()`, for a sync-matched A/B bypass.
    dry: Vec<[f32; 2]>,
    dry_pos: usize,
    lev_ramp: Ramp,
    band_ramps: [Ramp; BANDS],
    ctrl_count: usize,
}

/// Per band: (threshold offset dB, share of the intensity ratio, attack s, release s).
/// Offsets follow the typical spectral balance of a film mix so ordinary dialogue gets about the
/// same reduction in every band (level control without changing timbre); only bands that jump out
/// of balance (booms, harsh highs) get pulled down further.
const BAND_CFG: [(f32, f32, f32, f32); BANDS] = [
    (-1.0, 1.0, 0.020, 0.25),  // low: slow enough not to distort bass waveforms
    (1.5, 1.0, 0.010, 0.15),   // body
    (-10.0, 1.0, 0.006, 0.10), // presence
    (-18.0, 1.0, 0.002, 0.06), // air: sibilance, glass, gunshots
];

fn lerp(a: f32, b: f32, t: f32) -> f32 {
    a + (b - a) * t
}

impl Chain {
    pub fn new(fs: f32) -> Self {
        let hp = Coeffs::highpass(fs, 50.0, 0.7071);
        let mut c = Chain {
            fs,
            params: Params::default(),
            hpf: [Biquad::new(hp); 2],
            presence: [Biquad::default(); 2],
            leveler: Leveler::new(fs),
            xover: [Crossover4::new(fs, XOVER[0], XOVER[1], XOVER[2]); 2],
            comps: core::array::from_fn(|_| BandComp::new(fs)),
            limiter: Limiter::new(fs, LOOKAHEAD_MS),
            drive: 1.0,
            out_gain: 1.0,
            out_meter: LoudnessMeter::new(fs, 3.0),
            dry: Vec::new(),
            dry_pos: 0,
            lev_ramp: Ramp::new(),
            band_ramps: [Ramp::new(); BANDS],
            ctrl_count: 0,
        };
        c.dry = vec![[0.0; 2]; c.latency().max(1)];
        c.apply_params();
        c
    }

    pub fn sample_rate(&self) -> f32 {
        self.fs
    }

    pub fn latency(&self) -> usize {
        self.limiter.latency()
    }

    pub fn params(&self) -> Params {
        self.params
    }

    pub fn set_params(&mut self, p: Params) {
        self.params = p;
        self.apply_params();
    }

    pub fn set_param(&mut self, id: Param, v: f32) {
        // NaN/inf (e.g. `undefined` from JS) must never reach the DSP: f32::clamp passes NaN
        // through, and a NaN ceiling makes the limiter's clamp panic -> wasm trap -> silence.
        if !v.is_finite() {
            return;
        }
        match id {
            Param::Bypass => self.params.bypass = v >= 0.5,
            Param::Intensity => self.params.intensity = v.clamp(0.0, 1.0),
            Param::OutputDb => self.params.output_db = v.clamp(-30.0, 12.0),
            Param::CeilingDb => self.params.ceiling_db = v.clamp(-12.0, -0.1),
            Param::DialogDb => self.params.dialog_db = v.clamp(0.0, 9.0),
        }
        self.apply_params();
    }

    /// Map the macro controls onto every stage.
    fn apply_params(&mut self) {
        let p = self.params;
        let t = p.intensity;
        let fs = self.fs;

        let pres = Coeffs::peaking(fs, 3000.0, 0.8, p.dialog_db);
        for b in &mut self.presence {
            b.set(pres);
        }

        let lev = &mut self.leveler;
        lev.target_lufs = lerp(-20.0, -14.0, t);
        lev.max_boost_db = lerp(6.0, 20.0, t);
        lev.max_cut_db = lerp(6.0, 20.0, t);
        lev.set_speed(lerp(2.0, 0.4, t), lerp(3.0, 0.6, t));

        // Band thresholds sit below the leveler target; more intensity = lower + steeper.
        let base = lev.target_lufs - lerp(2.0, 10.0, t);
        let ratio = lerp(1.5, 6.0, t);
        for (c, &(off, rs, a, r)) in self.comps.iter_mut().zip(BAND_CFG.iter()) {
            c.threshold_db = base + off;
            c.ratio = 1.0 + (ratio - 1.0) * rs;
            c.knee_db = 6.0;
            c.makeup_db = 0.0;
            c.set_times(a, r);
        }

        self.drive = db_to_lin(lerp(0.0, 6.0, t) + p.output_db.max(0.0));
        self.limiter.ceiling = db_to_lin(p.ceiling_db);
        self.limiter.set_release(fs, lerp(0.15, 0.05, t));
        self.out_gain = db_to_lin(p.output_db.min(0.0));
    }

    pub fn meter(&self, m: Meter) -> f32 {
        match m {
            Meter::LevelerGainDb => self.leveler.gain_db,
            Meter::LowGrDb => self.comps[0].gr_db,
            Meter::LowMidGrDb => self.comps[1].gr_db,
            Meter::HighMidGrDb => self.comps[2].gr_db,
            Meter::HighGrDb => self.comps[3].gr_db,
            Meter::LimiterGrDb => 20.0 * self.limiter.gain.max(1e-6).log10(),
            Meter::InputLufs => self.leveler.loudness,
            Meter::OutputLufs => self.out_meter.lufs(),
        }
    }

    fn control_tick(&mut self) {
        let lev_db = self.leveler.update();
        self.lev_ramp.target(db_to_lin(lev_db));
        for (c, r) in self.comps.iter_mut().zip(self.band_ramps.iter_mut()) {
            r.target(db_to_lin(c.update()));
        }
    }

    /// Process a stereo block in place. Any length.
    pub fn process(&mut self, left: &mut [f32], right: &mut [f32]) {
        let n = left.len().min(right.len());
        // Bypass (A/B) keeps the whole chain running and outputs the dry signal delayed by the
        // chain's latency: switching is click-free and in sync, the leveler stays settled (no level
        // jump when switching back), and every meter keeps moving.
        let bypass = self.params.bypass;
        for i in 0..n {
            let dry = core::mem::replace(&mut self.dry[self.dry_pos], [left[i], right[i]]);
            self.dry_pos += 1;
            if self.dry_pos == self.dry.len() {
                self.dry_pos = 0;
            }

            if self.ctrl_count == 0 {
                self.control_tick();
                self.ctrl_count = CONTROL_BLOCK;
            }
            self.ctrl_count -= 1;

            let mut l = left[i];
            let mut r = right[i];
            if !l.is_finite() {
                l = 0.0;
            }
            if !r.is_finite() {
                r = 0.0;
            }

            l = self.presence[0].process(self.hpf[0].process(l));
            r = self.presence[1].process(self.hpf[1].process(r));

            self.leveler.detect(l, r);
            let g = self.lev_ramp.next();
            l *= g;
            r *= g;

            let bl = self.xover[0].split(l);
            let br = self.xover[1].split(r);
            let (mut sl, mut sr) = (0.0, 0.0);
            for b in 0..BANDS {
                self.comps[b].detect(bl[b], br[b]);
                let g = self.band_ramps[b].next();
                sl += bl[b] * g;
                sr += br[b] * g;
            }
            l = sl * self.drive;
            r = sr * self.drive;

            let (ol, or) = self.limiter.process(l, r);
            let (ol, or) = if bypass {
                let ok = |v: f32| if v.is_finite() { v } else { 0.0 };
                (ok(dry[0]), ok(dry[1]))
            } else {
                (ol * self.out_gain, or * self.out_gain)
            };
            self.out_meter.push(ol, or);
            left[i] = ol;
            right[i] = or;
        }
    }
}
