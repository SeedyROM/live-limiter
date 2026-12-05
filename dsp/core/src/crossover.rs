//! Phase-coherent 4-band Linkwitz-Riley (LR4, 24 dB/oct) crossover.
//!
//! Split at the middle frequency first, then split each half again. LR4 low + high sum to a
//! 2nd-order allpass, so each half is passed through the *other* half's allpass before its own
//! split. Every band then carries the same phase (AP1 * AP2 * AP3), which means
//! low + low-mid + high-mid + high == allpass(input): flat magnitude when the compressors are idle.

use crate::biquad::{Biquad, Coeffs};

const BUTTER_Q: f32 = core::f32::consts::FRAC_1_SQRT_2;

#[derive(Clone, Copy, Default)]
struct Lr4 {
    a: Biquad,
    b: Biquad,
}

impl Lr4 {
    fn new(c: Coeffs) -> Self {
        Lr4 {
            a: Biquad::new(c),
            b: Biquad::new(c),
        }
    }
    #[inline(always)]
    fn process(&mut self, x: f32) -> f32 {
        self.b.process(self.a.process(x))
    }
}

#[derive(Clone, Copy, Default)]
pub struct Crossover4 {
    lp2: Lr4,
    hp2: Lr4,
    /// low half: allpass at f3, then split at f1
    ap3: Biquad,
    lp1: Lr4,
    hp1: Lr4,
    /// high half: allpass at f1, then split at f3
    ap1: Biquad,
    lp3: Lr4,
    hp3: Lr4,
}

impl Crossover4 {
    /// Crossover points f1 < f2 < f3 (Hz).
    pub fn new(fs: f32, f1: f32, f2: f32, f3: f32) -> Self {
        Crossover4 {
            lp2: Lr4::new(Coeffs::lowpass(fs, f2, BUTTER_Q)),
            hp2: Lr4::new(Coeffs::highpass(fs, f2, BUTTER_Q)),
            ap3: Biquad::new(Coeffs::allpass(fs, f3, BUTTER_Q)),
            lp1: Lr4::new(Coeffs::lowpass(fs, f1, BUTTER_Q)),
            hp1: Lr4::new(Coeffs::highpass(fs, f1, BUTTER_Q)),
            ap1: Biquad::new(Coeffs::allpass(fs, f1, BUTTER_Q)),
            lp3: Lr4::new(Coeffs::lowpass(fs, f3, BUTTER_Q)),
            hp3: Lr4::new(Coeffs::highpass(fs, f3, BUTTER_Q)),
        }
    }

    /// Returns [low, low-mid, high-mid, high].
    #[inline(always)]
    pub fn split(&mut self, x: f32) -> [f32; 4] {
        let lo = self.ap3.process(self.lp2.process(x));
        let hi = self.ap1.process(self.hp2.process(x));
        [
            self.lp1.process(lo),
            self.hp1.process(lo),
            self.lp3.process(hi),
            self.hp3.process(hi),
        ]
    }
}
