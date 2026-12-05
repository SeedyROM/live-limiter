//! RBJ-cookbook biquads, transposed direct form II, f64 state.
//!
//! f64 is used for coefficients/state because low-frequency filters (38 Hz K-weighting HPF,
//! 60 Hz rumble HPF, 200 Hz crossover) lose precision in f32 at 48 kHz. Cost is negligible.

use core::f64::consts::PI;

#[derive(Clone, Copy, Debug, Default)]
pub struct Coeffs {
    b0: f64,
    b1: f64,
    b2: f64,
    a1: f64,
    a2: f64,
}

impl Coeffs {
    pub const IDENTITY: Coeffs = Coeffs {
        b0: 1.0,
        b1: 0.0,
        b2: 0.0,
        a1: 0.0,
        a2: 0.0,
    };

    fn norm(b0: f64, b1: f64, b2: f64, a0: f64, a1: f64, a2: f64) -> Self {
        Coeffs {
            b0: b0 / a0,
            b1: b1 / a0,
            b2: b2 / a0,
            a1: a1 / a0,
            a2: a2 / a0,
        }
    }

    fn w(fs: f32, f: f32, q: f32) -> (f64, f64, f64) {
        let w0 = 2.0 * PI * f as f64 / fs as f64;
        let (s, c) = w0.sin_cos();
        (c, s, s / (2.0 * q as f64))
    }

    pub fn lowpass(fs: f32, f: f32, q: f32) -> Self {
        let (c, _, a) = Self::w(fs, f, q);
        Self::norm(
            (1.0 - c) / 2.0,
            1.0 - c,
            (1.0 - c) / 2.0,
            1.0 + a,
            -2.0 * c,
            1.0 - a,
        )
    }

    pub fn highpass(fs: f32, f: f32, q: f32) -> Self {
        let (c, _, a) = Self::w(fs, f, q);
        Self::norm(
            (1.0 + c) / 2.0,
            -(1.0 + c),
            (1.0 + c) / 2.0,
            1.0 + a,
            -2.0 * c,
            1.0 - a,
        )
    }

    /// BS.1770 K-weighting stage 1 (pre-filter shelf), parametrized for any sample rate
    /// (same derivation as libebur128; matches the spec's 48 kHz coefficients).
    pub fn k_shelf(fs: f32) -> Self {
        let (fc, q, g_db) = (1681.974450955533, 0.7071752369554196, 3.999843853973347);
        let k = (PI * fc / fs as f64).tan();
        let vh = 10f64.powf(g_db / 20.0);
        let vb = vh.powf(0.4996667741545416);
        Self::norm(
            vh + vb * k / q + k * k,
            2.0 * (k * k - vh),
            vh - vb * k / q + k * k,
            1.0 + k / q + k * k,
            2.0 * (k * k - 1.0),
            1.0 - k / q + k * k,
        )
    }

    /// BS.1770 K-weighting stage 2 (RLB high-pass).
    pub fn k_highpass(fs: f32) -> Self {
        let (fc, q) = (38.13547087602444, 0.5003270373238773);
        let k = (PI * fc / fs as f64).tan();
        Self::norm(
            1.0,
            -2.0,
            1.0,
            1.0 + k / q + k * k,
            2.0 * (k * k - 1.0),
            1.0 - k / q + k * k,
        )
    }

    pub fn peaking(fs: f32, f: f32, q: f32, gain_db: f32) -> Self {
        let (c, _, a) = Self::w(fs, f, q);
        let big_a = 10f64.powf(gain_db as f64 / 40.0);
        Self::norm(
            1.0 + a * big_a,
            -2.0 * c,
            1.0 - a * big_a,
            1.0 + a / big_a,
            -2.0 * c,
            1.0 - a / big_a,
        )
    }

    /// 2nd-order allpass. With q = 1/sqrt(2) it equals an LR4 low + high pair summed at `f`
    /// (both are the same bilinear transform), which is what crossover phase compensation needs.
    pub fn allpass(fs: f32, f: f32, q: f32) -> Self {
        let (c, _, a) = Self::w(fs, f, q);
        Self::norm(1.0 - a, -2.0 * c, 1.0 + a, 1.0 + a, -2.0 * c, 1.0 - a)
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Biquad {
    c: Coeffs,
    z1: f64,
    z2: f64,
}

impl Default for Biquad {
    fn default() -> Self {
        Biquad {
            c: Coeffs::IDENTITY,
            z1: 0.0,
            z2: 0.0,
        }
    }
}

impl Biquad {
    pub fn new(c: Coeffs) -> Self {
        Biquad {
            c,
            z1: 0.0,
            z2: 0.0,
        }
    }

    /// Swap coefficients without clearing state (for live parameter changes).
    pub fn set(&mut self, c: Coeffs) {
        self.c = c;
    }

    #[inline(always)]
    pub fn process(&mut self, x: f32) -> f32 {
        let x = x as f64;
        let c = &self.c;
        let y = c.b0 * x + self.z1;
        self.z1 = c.b1 * x - c.a1 * y + self.z2;
        self.z2 = c.b2 * x - c.a2 * y;
        y as f32
    }
}
