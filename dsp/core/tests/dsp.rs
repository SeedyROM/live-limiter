use live_limiter_dsp::biquad::{Biquad, Coeffs};
use live_limiter_dsp::crossover::Crossover4;
use live_limiter_dsp::dynamics::{db_to_lin, BandComp, Leveler, CONTROL_BLOCK};
use live_limiter_dsp::limiter::Limiter;
use live_limiter_dsp::{Chain, Meter, Param, Params};

const FS: f32 = 48_000.0;

struct Rng(u32);
impl Rng {
    fn next(&mut self) -> f32 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 17;
        self.0 ^= self.0 << 5;
        (self.0 as f32 / u32::MAX as f32) * 2.0 - 1.0
    }
}

fn db(x: f32) -> f32 {
    20.0 * x.max(1e-12).log10()
}

fn rms(x: &[f32]) -> f32 {
    (x.iter().map(|v| v * v).sum::<f32>() / x.len() as f32).sqrt()
}

fn peak(x: &[f32]) -> f32 {
    x.iter().fold(0.0f32, |m, v| m.max(v.abs()))
}

/// Independent 8x oversampled peak (64-tap windowed sinc), for checking true-peak overshoot.
fn oversampled_peak(x: &[f32]) -> f32 {
    let half = 32i64;
    let mut p = peak(x);
    // skip edges where the kernel would be truncated (that causes fake Gibbs overshoot)
    for n in half..x.len() as i64 - half {
        for k in 1..8 {
            let frac = k as f32 / 8.0;
            let mut acc = 0.0;
            for j in -half + 1..=half {
                let idx = n + j;
                if idx < 0 || idx >= x.len() as i64 {
                    continue;
                }
                let t = frac - j as f32;
                let s = (std::f32::consts::PI * t).sin() / (std::f32::consts::PI * t);
                let w = 0.5 + 0.5 * (std::f32::consts::PI * t / half as f32).cos();
                acc += x[idx as usize] * s * w;
            }
            p = p.max(acc.abs());
        }
    }
    p
}

// ---------------------------------------------------------------- limiter

#[test]
fn limiter_never_exceeds_ceiling_sample_peak() {
    let mut lim = Limiter::new(FS, 5.0);
    lim.ceiling = db_to_lin(-1.0);
    let mut rng = Rng(1);
    let mut out = Vec::new();
    for i in 0..FS as usize * 5 {
        // noise at +12 dBFS with occasional +30 dBFS spikes
        let spike = if i % 9973 == 0 { 30.0 } else { 4.0 };
        let (l, r) = lim.process(rng.next() * spike, rng.next() * spike);
        out.push(l);
        out.push(r);
    }
    let p = peak(&out);
    assert!(
        p <= lim.ceiling + 1e-6,
        "peak {} > ceiling {}",
        p,
        lim.ceiling
    );
}

#[test]
fn limiter_controls_true_peak() {
    // Intersample-heavy signal: a sine at fs/4 phase-shifted by 45° has sample peaks 3 dB below
    // its true peak. A sample-peak limiter would let ~+3 dB through; we must not.
    let mut lim = Limiter::new(FS, 5.0);
    lim.ceiling = db_to_lin(-1.0);
    let n = 8000;
    let mut out = Vec::with_capacity(n);
    for i in 0..n {
        let x = 2.0 * (std::f32::consts::FRAC_PI_2 * i as f32 + std::f32::consts::FRAC_PI_4).sin();
        out.push(lim.process(x, x).0);
    }
    let tp = oversampled_peak(&out[2000..6000]);
    assert!(
        db(tp) <= -1.0 + 0.1,
        "true peak {:.2} dBTP exceeds ceiling",
        db(tp)
    );
}

#[test]
fn limiter_is_transparent_below_ceiling_and_latency_is_exact() {
    let mut lim = Limiter::new(FS, 5.0);
    lim.ceiling = db_to_lin(-1.0);
    let lat = lim.latency();
    let n = 4000;
    let input: Vec<f32> = (0..n).map(|i| 0.5 * (i as f32 * 0.05).sin()).collect();
    let out: Vec<f32> = input.iter().map(|&x| lim.process(x, x).0).collect();
    for i in lat..n {
        assert!((out[i] - input[i - lat]).abs() < 1e-6, "mismatch at {}", i);
    }
    assert_eq!(
        lat,
        240 - 1 + 6,
        "5 ms @ 48k lookahead + 6-tap true-peak delay"
    );
}

#[test]
fn limiter_gain_ramp_starts_before_the_peak() {
    // A single huge impulse: gain must already be fully down when it emerges from the delay
    // line, and reduction must begin ~lookahead samples earlier (no instant step).
    let mut lim = Limiter::new(FS, 5.0);
    lim.ceiling = 1.0;
    let lat = lim.latency();
    let n = 2000;
    let mut out = Vec::new();
    let mut gains = Vec::new();
    for i in 0..n {
        let x = if i == 500 { 4.0 } else { 0.1 };
        out.push(lim.process(x, x).0);
        gains.push(lim.gain);
    }
    assert!(
        (out[500 + lat] - 1.0).abs() < 1e-3,
        "impulse should hit ceiling exactly, got {}",
        out[500 + lat]
    );
    // the ramp spans ~L samples before the impulse emerges
    let ramp_start = gains.iter().position(|&g| g < 0.999).unwrap();
    let emerge = 500 + lat;
    assert!(
        emerge - ramp_start >= 200,
        "ramp too short: {} samples",
        emerge - ramp_start
    );
}

// ---------------------------------------------------------------- crossover

#[test]
fn crossover_sums_to_flat_magnitude() {
    let [f1, f2, f3] = live_limiter_dsp::chain::XOVER;
    for &f in &[
        30.0f32, 60.0, 120.0, 250.0, 600.0, 1000.0, 2000.0, 5000.0, 8000.0, 15000.0, 20000.0,
    ] {
        let mut xo = Crossover4::new(FS, f1, f2, f3);
        let n = FS as usize;
        let input: Vec<f32> = (0..n)
            .map(|i| (2.0 * std::f32::consts::PI * f * i as f32 / FS).sin())
            .collect();
        let out: Vec<f32> = input
            .iter()
            .map(|&x| xo.split(x).iter().sum::<f32>())
            .collect();
        let g = db(rms(&out[n / 2..]) / rms(&input[n / 2..]));
        assert!(
            g.abs() < 0.05,
            "{} Hz: sum is {:.3} dB, expected flat",
            f,
            g
        );
    }
}

#[test]
fn crossover_puts_each_tone_in_its_band() {
    // (tone Hz, band it belongs to): a boom must not land in the voice-body band, and vice versa
    let [f1, f2, f3] = live_limiter_dsp::chain::XOVER;
    for &(f, want) in &[(50.0f32, 0usize), (300.0, 1), (2500.0, 2), (10000.0, 3)] {
        let mut xo = Crossover4::new(FS, f1, f2, f3);
        let n = FS as usize;
        let mut bands = vec![Vec::with_capacity(n); 4];
        for i in 0..n {
            let s = xo.split((2.0 * std::f32::consts::PI * f * i as f32 / FS).sin());
            for b in 0..4 {
                bands[b].push(s[b]);
            }
        }
        let lv: Vec<f32> = bands.iter().map(|b| db(rms(&b[n / 2..]))).collect();
        for b in 0..4 {
            if b != want {
                assert!(
                    lv[want] - lv[b] > 12.0,
                    "{} Hz: band {} at {:.1} dB vs own band {} at {:.1} dB",
                    f,
                    b,
                    lv[b],
                    want,
                    lv[want]
                );
            }
        }
    }
}

// ---------------------------------------------------------------- dynamics

#[test]
fn compressor_static_curve() {
    let mut c = BandComp::new(FS);
    c.threshold_db = -20.0;
    c.ratio = 4.0;
    c.knee_db = 6.0;
    assert_eq!(c.curve(-40.0), 0.0);
    assert!(
        (c.curve(0.0) - (-15.0)).abs() < 1e-4,
        "20 dB over at 4:1 -> -15 dB"
    );
    // soft knee is continuous and monotonic
    let mut prev = 0.0;
    for i in 0..200 {
        let lvl = -30.0 + i as f32 * 0.1;
        let g = c.curve(lvl);
        assert!(g <= prev + 1e-6);
        prev = g;
    }
    c.set_times(0.01, 0.1);
}

fn run_leveler(lev: &mut Leveler, seconds: f32, amp: f32, rng: &mut Rng) {
    let n = (seconds * FS) as usize;
    for i in 0..n {
        let x = rng.next() * amp;
        lev.detect(x, x);
        if i % CONTROL_BLOCK == 0 {
            lev.update();
        }
    }
}

#[test]
fn leveler_boosts_quiet_and_cuts_loud() {
    let mut rng = Rng(7);
    let mut lev = Leveler::new(FS);
    lev.target_lufs = -18.0;
    lev.max_boost_db = 12.0;
    lev.max_cut_db = 12.0;
    run_leveler(&mut lev, 15.0, db_to_lin(-36.0), &mut rng);
    assert!(
        (lev.gain_db - 12.0).abs() < 0.5,
        "quiet input should hit max boost, got {}",
        lev.gain_db
    );

    run_leveler(&mut lev, 15.0, db_to_lin(-10.0), &mut rng);
    assert!(
        lev.gain_db < -5.0,
        "loud input should be cut, got {}",
        lev.gain_db
    );
}

#[test]
fn leveler_holds_gain_through_silence() {
    let mut rng = Rng(9);
    let mut lev = Leveler::new(FS);
    lev.target_lufs = -18.0;
    lev.max_boost_db = 12.0;
    run_leveler(&mut lev, 10.0, db_to_lin(-28.0), &mut rng);
    let before = lev.gain_db;
    run_leveler(&mut lev, 10.0, 0.0, &mut rng);
    assert!(
        (lev.gain_db - before).abs() < 0.5,
        "silence must not pump gain: {} -> {}",
        before,
        lev.gain_db
    );
}

// ---------------------------------------------------------------- full chain

/// Synthetic movie: quiet "dialogue" (mid-band noise, syllable-modulated, ~-36 dBFS RMS, about
/// where streaming mixes put dialogue) with a 1 s low-heavy "explosion" at ~-16 dBFS RMS every 6 s.
fn synthetic_movie(seconds: f32) -> (Vec<f32>, Vec<f32>) {
    let mut rng = Rng(42);
    let n = (seconds * FS) as usize;
    let mut bp = [Biquad::new(Coeffs::peaking(FS, 1000.0, 0.5, 0.0)); 1];
    let mut dlg_lp = Biquad::new(Coeffs::lowpass(FS, 3500.0, 0.7));
    let mut dlg_hp = Biquad::new(Coeffs::highpass(FS, 200.0, 0.7));
    let mut boom_lp = Biquad::new(Coeffs::lowpass(FS, 400.0, 0.7));
    let (mut l, mut r) = (Vec::with_capacity(n), Vec::with_capacity(n));
    for i in 0..n {
        let t = i as f32 / FS;
        let syll = 0.5 + 0.5 * (2.0 * std::f32::consts::PI * 4.0 * t).sin().max(0.0);
        let d = dlg_lp.process(dlg_hp.process(bp[0].process(rng.next()))) * syll * 0.1;
        let phase = t % 6.0;
        let boom = if (4.5..5.5).contains(&phase) {
            boom_lp.process(rng.next()) * 2.2 * (1.0 - (phase - 4.5))
        } else {
            boom_lp.process(0.0)
        };
        l.push(d + boom);
        r.push(d * 0.9 + boom);
    }
    (l, r)
}

/// Spread (p90 - p10, dB) of 400 ms RMS windows over non-silent parts.
fn loudness_spread(x: &[f32]) -> f32 {
    let w = (0.4 * FS) as usize;
    let mut v: Vec<f32> = x
        .chunks(w / 2)
        .filter(|c| c.len() == w / 2)
        .map(|c| db(rms(c)))
        .filter(|&d| d > -70.0)
        .collect();
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    v[v.len() * 9 / 10] - v[v.len() / 10]
}

#[test]
fn chain_flattens_dialogue_vs_explosions() {
    let (mut l, mut r) = synthetic_movie(60.0);
    let before = loudness_spread(&l);
    let mut chain = Chain::new(FS);
    chain.set_param(Param::Intensity, 0.7);
    for (bl, br) in l.chunks_mut(128).zip(r.chunks_mut(128)) {
        chain.process(bl, br);
    }
    let skip = (10.0 * FS) as usize; // let the leveler settle
    let after = loudness_spread(&l[skip..]);
    println!(
        "loudness spread: before {:.1} dB, after {:.1} dB",
        before, after
    );
    // Gross regression guard only. This synthetic "explosion" is noise low-passed at 400 Hz, so most
    // of it sits in the voice-body band, which is deliberately compressed only as much as ordinary
    // dialogue (ducking that band is what made voices thin). 3-band chain: 17.2 -> 7.3; 4-band: -> 9.6.
    // The real judge is `npm run render` on a film: there the 4-band chain is flatter (Tears of Steel,
    // Movie preset: p90-p10 3.8 -> 3.6 LU, loudest-vs-typical 2.5 -> 2.3 LU) and far less bright.
    assert!(
        after < before * 0.6,
        "expected spread to drop by 40%+: {:.1} -> {:.1}",
        before,
        after
    );
    assert!(peak(&l) <= db_to_lin(-1.0) + 1e-6);
    assert!(peak(&r) <= db_to_lin(-1.0) + 1e-6);
}

#[test]
fn chain_survives_nan_and_huge_input() {
    let mut chain = Chain::new(FS);
    let mut l = vec![f32::NAN; 512];
    let mut r = vec![1e9; 512];
    l[3] = f32::INFINITY;
    chain.process(&mut l, &mut r);
    let mut l2 = vec![0.1; 4096];
    let mut r2 = vec![0.1; 4096];
    chain.process(&mut l2, &mut r2);
    assert!(l2
        .iter()
        .chain(r2.iter())
        .all(|v| v.is_finite() && v.abs() <= 1.0));
}

#[test]
fn bypass_is_bit_exact_and_latency_matched() {
    let mut chain = Chain::new(FS);
    chain.set_params(Params {
        bypass: true,
        ..Params::default()
    });
    let lat = chain.latency();
    let mut rng = Rng(3);
    let input: Vec<f32> = (0..1000).map(|_| rng.next()).collect();
    let mut l = input.clone();
    let mut r = input.clone();
    chain.process(&mut l, &mut r);
    // dry signal, delayed by exactly the processed path's latency so A/B stays in sync
    assert!(l[..lat].iter().all(|&v| v == 0.0));
    assert_eq!(&l[lat..], &input[..1000 - lat]);
    // and the chain kept running underneath, so meters move in bypass
    assert!(
        chain.meter(Meter::InputLufs) > -70.0,
        "leveler should still be measuring in bypass"
    );
}

#[test]
fn ffi_roundtrip() {
    use live_limiter_dsp::*;
    unsafe {
        let p = ll_new(48_000.0);
        assert_eq!(ll_latency(p), 245);
        ll_set_param(p, 1, 1.0);
        let lp = ll_buffer(p, 0);
        let rp = ll_buffer(p, 1);
        for blk in 0..400 {
            for i in 0..128 {
                // quiet 1 kHz tone (~-43 dBFS) with one huge spike block
                let n = (blk * 128 + i) as f32;
                let v = if blk == 200 {
                    3.0
                } else {
                    0.01 * (n * 0.1309).sin()
                };
                *lp.add(i) = v;
                *rp.add(i) = v;
            }
            ll_process(p, 128);
            if blk == 199 {
                assert!(
                    ll_meter(p, 0) > 0.0,
                    "leveler should be boosting quiet input"
                );
            }
            for i in 0..128 {
                assert!((*lp.add(i)).abs() <= 0.9 && (*rp.add(i)).is_finite());
            }
        }
        assert!(ll_meter(p, 4) <= 0.0);
        ll_free(p);
    }
}

#[test]
#[ignore]
fn debug_trace_synthetic() {
    use live_limiter_dsp::Meter;
    let (mut l, mut r) = synthetic_movie(24.0);
    let inp = l.clone();
    let mut chain = Chain::new(FS);
    chain.set_param(Param::Intensity, 0.7);
    let hop = (FS * 0.25) as usize;
    for (k, (bl, br)) in l.chunks_mut(hop).zip(r.chunks_mut(hop)).enumerate() {
        for (a, b) in bl.chunks_mut(128).zip(br.chunks_mut(128)) {
            chain.process(a, b);
        }
        println!(
            "t={:5.2} in {:6.1} out {:6.1} | lev {:6.1} lufs {:6.1} | gr {:5.1} {:5.1} {:5.1} {:5.1} | lim {:5.1}",
            k as f32 * 0.25,
            db(rms(&inp[k * hop..(k + 1) * hop])),
            db(rms(bl)),
            chain.meter(Meter::LevelerGainDb),
            chain.meter(Meter::InputLufs),
            chain.meter(Meter::LowGrDb),
            chain.meter(Meter::LowMidGrDb),
            chain.meter(Meter::HighMidGrDb),
            chain.meter(Meter::HighGrDb),
            chain.meter(Meter::LimiterGrDb)
        );
    }
}

#[test]
fn output_meter_reads_bs1770_reference() {
    // BS.1770: a 997 Hz sine at amplitude A in both channels reads 20*log10(A) LUFS (+-0.1).
    let mut c = Chain::new(FS);
    c.set_param(Param::Bypass, 1.0);
    let n = (30.0 * FS) as usize; // 3 s window: let it settle fully
    let mut l: Vec<f32> = (0..n)
        .map(|i| 0.1 * (2.0 * std::f32::consts::PI * 997.0 * i as f32 / FS).sin())
        .collect();
    let mut r = l.clone();
    for (bl, br) in l.chunks_mut(128).zip(r.chunks_mut(128)) {
        c.process(bl, br);
    }
    let lufs = c.meter(Meter::OutputLufs);
    assert!(
        (lufs - -20.0).abs() < 0.15,
        "997 Hz @ -20 dBFS read {lufs} LUFS"
    );
}

#[test]
fn positive_output_gain_is_louder_but_never_clips() {
    let (src_l, src_r) = synthetic_movie(30.0);
    let render = |out_db: f32| {
        let mut c = Chain::new(FS);
        c.set_params(Params {
            intensity: 0.6,
            output_db: out_db,
            ..Params::default()
        });
        let (mut l, mut r) = (src_l.clone(), src_r.clone());
        for (bl, br) in l.chunks_mut(128).zip(r.chunks_mut(128)) {
            c.process(bl, br);
        }
        let skip = (5.0 * FS) as usize;
        (
            rms(&l[skip..]),
            peak(&l[skip..]).max(peak(&r[skip..])),
            oversampled_peak(&l[skip..]),
        )
    };
    let (rms0, _, _) = render(0.0);
    let (rms6, pk6, tp6) = render(6.0);
    let (rms12, pk12, tp12) = render(12.0);
    let (rms_m6, _, _) = render(-6.0);
    let ceil = db_to_lin(-1.0);
    for (pk, tp) in [(pk6, tp6), (pk12, tp12)] {
        assert!(
            pk <= ceil * 1.0001,
            "sample peak {} dBFS over ceiling",
            db(pk)
        );
        assert!(
            db(tp) <= -1.0 + 0.1,
            "true peak {} dBTP over ceiling",
            db(tp)
        );
    }
    let g6 = db(rms6) - db(rms0);
    let g12 = db(rms12) - db(rms0);
    assert!(
        g6 > 3.0 && g12 > g6 + 2.0,
        "+6 dB gave {g6:.1} dB, +12 dB gave {g12:.1} dB louder"
    );
    assert!(
        (db(rms_m6) - db(rms0) - -6.0).abs() < 0.05,
        "negative gain should be an exact trim"
    );
}

#[test]
fn ceiling_control_holds_at_minus_0_1_dbtp() {
    // the hottest setting the UI allows: +12 dB into a -0.1 dBTP ceiling must still not clip
    let (mut l, mut r) = synthetic_movie(20.0);
    let mut c = Chain::new(FS);
    c.set_params(Params {
        intensity: 1.0,
        output_db: 12.0,
        ceiling_db: -0.1,
        ..Params::default()
    });
    for (bl, br) in l.chunks_mut(128).zip(r.chunks_mut(128)) {
        c.process(bl, br);
    }
    let skip = (2.0 * FS) as usize;
    let pk = peak(&l[skip..]).max(peak(&r[skip..]));
    let tp = oversampled_peak(&l[skip..]).max(oversampled_peak(&r[skip..]));
    assert!(
        pk <= db_to_lin(-0.1) * 1.0001,
        "sample peak {} dBFS",
        db(pk)
    );
    assert!(db(tp) <= 0.0, "true peak {} dBTP: would clip a DAC", db(tp));
    assert!(
        db(pk) > -0.6,
        "should actually be riding the ceiling, got {} dBFS",
        db(pk)
    );
}

#[test]
fn non_finite_params_are_ignored() {
    // Regression: `undefined` from JS arrives as NaN. A NaN ceiling used to panic in the limiter
    // (f32::clamp with NaN bounds) -> wasm trap -> silent tab.
    for id in [
        Param::Bypass,
        Param::Intensity,
        Param::OutputDb,
        Param::CeilingDb,
        Param::DialogDb,
    ] {
        let mut c = Chain::new(FS);
        c.set_param(id, f32::NAN);
        c.set_param(id, f32::INFINITY);
        assert_eq!(
            c.params(),
            Params::default(),
            "{id:?} accepted a non-finite value"
        );
        let mut l: Vec<f32> = (0..9600).map(|i| 0.2 * (i as f32 * 0.0576).sin()).collect();
        let mut r = l.clone();
        for (a, b) in l.chunks_mut(128).zip(r.chunks_mut(128)) {
            c.process(a, b);
        }
        assert!(
            l.iter().all(|v| v.is_finite()) && peak(&l[4800..]) > 0.05,
            "{id:?}: no audio"
        );
    }
}
