//! Lookahead true-peak brickwall limiter.
//!
//! Pipeline per sample:
//!   true-peak estimate (4x polyphase sinc interpolation)
//!   -> required gain  g = min(1, ceiling / peak)
//!   -> sliding minimum over the lookahead window (L samples)
//!   -> release smoothing (instant down, exponential up)
//!   -> box (moving-average) filter of length L
//!   -> multiply the audio, delayed so the gain ramp lands before the peak.
//!
//! The min-then-box construction guarantees the smoothed gain is <= the required gain at every
//! sample (each box input already covers the peak), so there's no overshoot and no clipping, while
//! the ramp is a smooth L-sample fade rather than an instant step (no distortion clicks).

use std::collections::VecDeque;

/// Taps on each side of the interpolation point for true-peak detection.
const TP_HALF: usize = 6;
const TP_PHASES: usize = 3; // points at 1/4, 2/4, 3/4 between samples

pub struct Limiter {
    pub ceiling: f32,
    lookahead: usize,
    rel_coef: f32,
    // true-peak interpolator
    tp_kernel: [[f32; 2 * TP_HALF]; TP_PHASES],
    hist: [[f32; 2 * TP_HALF]; 2],
    hist_pos: usize,
    // sliding min: (sample index, gain)
    minq: VecDeque<(u64, f32)>,
    idx: u64,
    rel_state: f32,
    // box filter
    boxbuf: Vec<f32>,
    box_pos: usize,
    box_sum: f64,
    // audio delay line
    delay: Vec<[f32; 2]>,
    delay_pos: usize,
    /// Most recent applied gain, linear.
    pub gain: f32,
}

impl Limiter {
    pub fn new(fs: f32, lookahead_ms: f32) -> Self {
        let lookahead = ((lookahead_ms * 0.001 * fs).round() as usize).max(1);
        let mut tp_kernel = [[0.0f32; 2 * TP_HALF]; TP_PHASES];
        for (p, phase) in tp_kernel.iter_mut().enumerate() {
            let frac = (p + 1) as f32 / 4.0;
            let mut sum = 0.0;
            for (j, tap) in phase.iter_mut().enumerate() {
                // tap j corresponds to sample offset (j - TP_HALF + 1) relative to the left
                // neighbour of the interpolation point.
                let t = frac - (j as f32 - TP_HALF as f32 + 1.0);
                let sinc = if t.abs() < 1e-6 {
                    1.0
                } else {
                    (core::f32::consts::PI * t).sin() / (core::f32::consts::PI * t)
                };
                // Hann window over the kernel span.
                let wpos = (t + TP_HALF as f32) / (2.0 * TP_HALF as f32);
                let w = 0.5 - 0.5 * (2.0 * core::f32::consts::PI * wpos).cos();
                *tap = sinc * w;
                sum += *tap;
            }
            for tap in phase.iter_mut() {
                *tap /= sum; // unity DC gain
            }
        }
        let latency = lookahead - 1 + TP_HALF;
        let mut l = Limiter {
            ceiling: 0.891, // -1 dBFS
            lookahead,
            rel_coef: 0.0,
            tp_kernel,
            hist: [[0.0; 2 * TP_HALF]; 2],
            hist_pos: 0,
            minq: VecDeque::with_capacity(lookahead + 2),
            idx: 0,
            rel_state: 1.0,
            boxbuf: vec![1.0; lookahead],
            box_pos: 0,
            box_sum: lookahead as f64,
            delay: vec![[0.0; 2]; latency.max(1)],
            delay_pos: 0,
            gain: 1.0,
        };
        l.set_release(fs, 0.08);
        l
    }

    pub fn set_release(&mut self, fs: f32, release_s: f32) {
        self.rel_coef = crate::dynamics::coef(release_s, fs);
    }

    /// Total delay in samples between input and output.
    pub fn latency(&self) -> usize {
        self.lookahead - 1 + TP_HALF
    }

    /// Max of |x| over a sample and the 3 interpolated points after it, for the sample
    /// TP_HALF steps back in history (interpolation needs TP_HALF samples of future).
    #[inline(always)]
    fn true_peak(&mut self, l: f32, r: f32) -> f32 {
        let n = 2 * TP_HALF;
        self.hist[0][self.hist_pos] = l;
        self.hist[1][self.hist_pos] = r;
        self.hist_pos = (self.hist_pos + 1) % n;
        // oldest sample is at hist_pos; "left neighbour" of interpolation is index TP_HALF-1 from oldest.
        let mut peak = 0.0f32;
        for ch in 0..2 {
            let h = &self.hist[ch];
            let centre = h[(self.hist_pos + TP_HALF - 1) % n];
            peak = peak.max(centre.abs());
            for phase in &self.tp_kernel {
                let mut acc = 0.0f32;
                for (j, tap) in phase.iter().enumerate() {
                    acc += tap * h[(self.hist_pos + j) % n];
                }
                peak = peak.max(acc.abs());
            }
        }
        peak
    }

    #[inline(always)]
    pub fn process(&mut self, l: f32, r: f32) -> (f32, f32) {
        // Alignment: at call k the true-peak estimate is for sample k - TP_HALF. After the
        // L-wide sliding min and L-wide box, every box input covers sample k - TP_HALF - (L-1),
        // which is exactly what the delay line (latency = TP_HALF + L - 1) outputs now.
        let peak = self.true_peak(l, r);
        let req = if peak > self.ceiling {
            self.ceiling / peak
        } else {
            1.0
        };

        // sliding minimum over last L values
        let i = self.idx;
        self.idx += 1;
        while let Some(&(_, v)) = self.minq.back() {
            if v >= req {
                self.minq.pop_back();
            } else {
                break;
            }
        }
        self.minq.push_back((i, req));
        while let Some(&(j, _)) = self.minq.front() {
            if j + (self.lookahead as u64) <= i {
                self.minq.pop_front();
            } else {
                break;
            }
        }
        let m = self.minq.front().map(|&(_, v)| v).unwrap_or(1.0);

        // release: instant attack (box filter provides the smooth ramp), exponential release
        self.rel_state = if m < self.rel_state {
            m
        } else {
            m + (self.rel_state - m) * self.rel_coef
        };

        // box filter
        self.box_sum += self.rel_state as f64 - self.boxbuf[self.box_pos] as f64;
        self.boxbuf[self.box_pos] = self.rel_state;
        self.box_pos += 1;
        if self.box_pos == self.lookahead {
            self.box_pos = 0;
            // periodically recompute to kill floating-point drift
            self.box_sum = self.boxbuf.iter().map(|&v| v as f64).sum();
        }
        let g = (self.box_sum / self.lookahead as f64) as f32;
        self.gain = g;

        // delay line
        let d = self.delay[self.delay_pos];
        self.delay[self.delay_pos] = [l, r];
        self.delay_pos += 1;
        if self.delay_pos == self.delay.len() {
            self.delay_pos = 0;
        }

        // Safety clamp: the true-peak path should already guarantee this, but never let a
        // sample past the ceiling no matter what.
        // max/min rather than clamp: clamp panics on NaN bounds, and a panic here is silence.
        let c = self.ceiling;
        ((d[0] * g).max(-c).min(c), (d[1] * g).max(-c).min(c))
    }
}
