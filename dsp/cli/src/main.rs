//! ll-render: run a WAV through the live-limiter chain and report before/after loudness stats
//! measured with an independent EBU R128 implementation (the `ebur128` crate).
//!
//!   ll-render in.wav out.wav [--intensity 0.5] [--dialog 2] [--ceiling -1]

use std::time::Instant;

use ebur128::{EbuR128, Mode};
use live_limiter_dsp::biquad::{Biquad, Coeffs};
use live_limiter_dsp::{Chain, Meter, Param};

const BLOCK: usize = 128;

struct Stats {
    integrated: f64,
    lra: f64,
    true_peak_db: f64,
    st_p10: f64,
    st_p50: f64,
    st_p90: f64,
    st_p99: f64,
    /// Fraction of (non-silent) time the short-term loudness is within ±3 LU of its median.
    within_3lu: f64,
}

fn analyze(l: &[f32], r: &[f32], fs: u32) -> Stats {
    let mut m = EbuR128::new(2, fs, Mode::I | Mode::LRA | Mode::TRUE_PEAK | Mode::S).unwrap();
    let hop = (fs / 10) as usize; // short-term reading every 100 ms
    let mut st = Vec::new();
    let mut inter = vec![0f32; hop * 2];
    let mut pos = 0;
    while pos < l.len() {
        let n = hop.min(l.len() - pos);
        for i in 0..n {
            inter[2 * i] = l[pos + i];
            inter[2 * i + 1] = r[pos + i];
        }
        m.add_frames_f32(&inter[..2 * n]).unwrap();
        pos += n;
        if pos >= 3 * fs as usize {
            let s = m.loudness_shortterm().unwrap();
            if s.is_finite() && s > -60.0 {
                st.push(s);
            }
        }
    }
    st.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let pct = |p: f64| {
        st.get(((st.len() as f64 - 1.0) * p) as usize)
            .copied()
            .unwrap_or(f64::NAN)
    };
    let med = pct(0.5);
    let within =
        st.iter().filter(|&&v| (v - med).abs() <= 3.0).count() as f64 / st.len().max(1) as f64;
    let tp = m.true_peak(0).unwrap().max(m.true_peak(1).unwrap());
    Stats {
        integrated: m.loudness_global().unwrap(),
        lra: m.loudness_range().unwrap(),
        true_peak_db: 20.0 * tp.max(1e-9).log10(),
        st_p10: pct(0.1),
        st_p50: med,
        st_p90: pct(0.9),
        st_p99: pct(0.99),
        within_3lu: within,
    }
}

/// Octave-band centres for the tonal-balance report.
const OCTAVES: [f32; 9] = [
    63.0, 125.0, 250.0, 500.0, 1000.0, 2000.0, 4000.0, 8000.0, 16000.0,
];

/// Per-window (400 ms) power in dB for each octave band: 4th-order band (2x HP + 2x LP at the edges).
/// Returns [window][octave].
fn octave_windows(l: &[f32], r: &[f32], fs: u32) -> Vec<Vec<f64>> {
    let fsf = fs as f32;
    let win = (fs as usize * 2) / 5;
    let nwin = l.len() / win;
    let mut out = vec![vec![0f64; OCTAVES.len()]; nwin];
    for (o, &fc) in OCTAVES.iter().enumerate() {
        let lo = fc / std::f32::consts::SQRT_2;
        let hi = (fc * std::f32::consts::SQRT_2).min(fsf * 0.45);
        let mk = || {
            [
                Biquad::new(Coeffs::highpass(fsf, lo, 0.7071)),
                Biquad::new(Coeffs::highpass(fsf, lo, 0.7071)),
                Biquad::new(Coeffs::lowpass(fsf, hi, 0.7071)),
                Biquad::new(Coeffs::lowpass(fsf, hi, 0.7071)),
            ]
        };
        let (mut fl, mut fr) = (mk(), mk());
        for w in 0..nwin {
            let mut e = 0f64;
            for i in w * win..(w + 1) * win {
                let a = fl.iter_mut().fold(l[i], |x, f| f.process(x));
                let b = fr.iter_mut().fold(r[i], |x, f| f.process(x));
                e += (a * a + b * b) as f64;
            }
            out[w][o] = 10.0 * (e / win as f64 + 1e-20).log10();
        }
    }
    out
}

/// Tonal change: per window, each octave's change minus the window's broadband change, then the
/// median over windows. ~0 everywhere = the chain changed level, not timbre. Returns (all, quiet half).
fn tonal_change(before: &[Vec<f64>], after: &[Vec<f64>]) -> (Vec<f64>, Vec<f64>) {
    let total = |v: &[f64]| 10.0 * v.iter().map(|d| 10f64.powf(d / 10.0)).sum::<f64>().log10();
    let mut rows: Vec<(f64, Vec<f64>)> = before
        .iter()
        .zip(after)
        .filter(|(b, _)| total(b) > -60.0)
        .map(|(b, a)| {
            let d = total(a) - total(b);
            (total(b), b.iter().zip(a).map(|(x, y)| y - x - d).collect())
        })
        .collect();
    rows.sort_by(|x, y| x.0.partial_cmp(&y.0).unwrap());
    let median = |rs: &[(f64, Vec<f64>)]| -> Vec<f64> {
        (0..OCTAVES.len())
            .map(|o| {
                let mut v: Vec<f64> = rs.iter().map(|r| r.1[o]).collect();
                v.sort_by(|a, b| a.partial_cmp(b).unwrap());
                v.get(v.len() / 2).copied().unwrap_or(f64::NAN)
            })
            .collect()
    };
    (median(&rows), median(&rows[..rows.len() / 2]))
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 3 {
        eprintln!(
            "usage: ll-render in.wav out.wav [--intensity 0..1] [--dialog dB] [--ceiling dBTP]"
        );
        std::process::exit(2);
    }
    let mut intensity = 0.5f32;
    let mut dialog = 2.0f32;
    let mut ceiling = -1.0f32;
    let mut i = 3;
    while i + 1 < args.len() {
        let v: f32 = args[i + 1].parse().expect("numeric flag value");
        match args[i].as_str() {
            "--intensity" => intensity = v,
            "--dialog" => dialog = v,
            "--ceiling" => ceiling = v,
            f => panic!("unknown flag {f}"),
        }
        i += 2;
    }

    let mut reader = hound::WavReader::open(&args[1]).expect("open input wav");
    let spec = reader.spec();
    let ch = spec.channels as usize;
    let fs = spec.sample_rate;
    let samples: Vec<f32> = match spec.sample_format {
        hound::SampleFormat::Float => reader.samples::<f32>().map(|s| s.unwrap()).collect(),
        hound::SampleFormat::Int => {
            let scale = 1.0 / (1i64 << (spec.bits_per_sample - 1)) as f32;
            reader
                .samples::<i32>()
                .map(|s| s.unwrap() as f32 * scale)
                .collect()
        }
    };
    let frames = samples.len() / ch;
    let mut l: Vec<f32> = (0..frames).map(|f| samples[f * ch]).collect();
    let mut r: Vec<f32> = (0..frames)
        .map(|f| samples[f * ch + (1.min(ch - 1))])
        .collect();

    let before = analyze(&l, &r, fs);
    let oct_before = octave_windows(&l, &r, fs);

    let mut chain = Chain::new(fs as f32);
    chain.set_param(Param::Intensity, intensity);
    chain.set_param(Param::DialogDb, dialog);
    chain.set_param(Param::CeilingDb, ceiling);
    let lat = chain.latency();
    l.extend(std::iter::repeat(0.0).take(lat));
    r.extend(std::iter::repeat(0.0).take(lat));

    let t0 = Instant::now();
    const GR: [Meter; 5] = [
        Meter::LowGrDb,
        Meter::LowMidGrDb,
        Meter::HighMidGrDb,
        Meter::HighGrDb,
        Meter::LimiterGrDb,
    ];
    let mut gr: Vec<Vec<f32>> = vec![Vec::new(); GR.len()];
    for (k, (bl, br)) in l.chunks_mut(BLOCK).zip(r.chunks_mut(BLOCK)).enumerate() {
        chain.process(bl, br);
        if k % 16 == 0 {
            for (v, &m) in gr.iter_mut().zip(GR.iter()) {
                v.push(chain.meter(m));
            }
        }
    }
    let elapsed = t0.elapsed().as_secs_f64();
    // gain reduction is <= 0: p50 = typical, p10 = the hard hits
    let gr_pct = |v: &mut Vec<f32>, p: f64| {
        v.sort_by(|a, b| a.partial_cmp(b).unwrap());
        v.get(((v.len() as f64 - 1.0) * p) as usize)
            .copied()
            .unwrap_or(f32::NAN)
    };
    let gr_stats: Vec<(f32, f32)> = gr
        .iter_mut()
        .map(|v| (gr_pct(v, 0.5), gr_pct(v, 0.1)))
        .collect();
    let l = &l[lat..];
    let r = &r[lat..];

    let after = analyze(l, r, fs);
    let oct_after = octave_windows(l, r, fs);

    let mut w = hound::WavWriter::create(
        &args[2],
        hound::WavSpec {
            channels: 2,
            sample_rate: fs,
            bits_per_sample: 32,
            sample_format: hound::SampleFormat::Float,
        },
    )
    .expect("create output wav");
    for f in 0..l.len() {
        w.write_sample(l[f]).unwrap();
        w.write_sample(r[f]).unwrap();
    }
    w.finalize().unwrap();

    let dur = frames as f64 / fs as f64;
    println!(
        "{}  ({:.0}s @ {} Hz, intensity {:.2}, latency {} samples = {:.1} ms)",
        args[1],
        dur,
        fs,
        intensity,
        lat,
        lat as f64 * 1000.0 / fs as f64
    );
    println!("                         before     after");
    println!(
        "integrated LUFS        {:8.1}  {:8.1}",
        before.integrated, after.integrated
    );
    println!(
        "loudness range (LU)    {:8.1}  {:8.1}",
        before.lra, after.lra
    );
    println!(
        "true peak (dBTP)       {:8.1}  {:8.1}",
        before.true_peak_db, after.true_peak_db
    );
    println!(
        "short-term p10 LUFS    {:8.1}  {:8.1}",
        before.st_p10, after.st_p10
    );
    println!(
        "short-term p50 LUFS    {:8.1}  {:8.1}",
        before.st_p50, after.st_p50
    );
    println!(
        "short-term p90 LUFS    {:8.1}  {:8.1}",
        before.st_p90, after.st_p90
    );
    println!(
        "p90-p10 spread (LU)    {:8.1}  {:8.1}",
        before.st_p90 - before.st_p10,
        after.st_p90 - after.st_p10
    );
    println!(
        "loudest vs typical p99-p50{:6.1}  {:8.1}",
        before.st_p99 - before.st_p50,
        after.st_p99 - after.st_p50
    );
    println!(
        "time within ±3 LU      {:7.0}%  {:7.0}%",
        before.within_3lu * 100.0,
        after.within_3lu * 100.0
    );
    // Tonal balance (median per 400 ms window, relative to that window's level change).
    // Flat = the chain changed level, not timbre. Low bands down / high bands up = thinner, "tinny".
    let (all, quiet) = tonal_change(&oct_before, &oct_after);
    for (label, v) in [
        ("tonal change, all", &all),
        ("tonal change, quiet half", &quiet),
    ] {
        print!("{label:<25}");
        for (fc, d) in OCTAVES.iter().zip(v.iter()) {
            let name = if *fc >= 1000.0 {
                format!("{}k", fc / 1000.0)
            } else {
                format!("{fc}")
            };
            print!(" {name}:{d:+.1}");
        }
        println!();
    }
    print!("gain reduction p50/p10 ");
    for (name, (p50, p10)) in ["low", "body", "presence", "air", "limiter"]
        .iter()
        .zip(&gr_stats)
    {
        print!(" {name}:{p50:.1}/{p10:.1}");
    }
    println!();
    println!(
        "speed: {:.0}x realtime (single core, native)",
        dur / elapsed
    );
}
