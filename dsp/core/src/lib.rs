//! live-limiter DSP core. Pure Rust, no dependencies, builds for native (tests / CLI) and
//! `wasm32-unknown-unknown` (AudioWorklet). The C ABI below is the whole WASM surface:
//! JS writes samples into two f32 buffers inside WASM memory, calls `ll_process`, reads them back.

pub mod biquad;
pub mod chain;
pub mod crossover;
pub mod dynamics;
pub mod limiter;

pub use chain::{Chain, Meter, Param, Params};

/// Largest block `ll_process` accepts. AudioWorklet uses 128.
pub const MAX_BLOCK: usize = 1024;

pub struct Instance {
    chain: Chain,
    left: Vec<f32>,
    right: Vec<f32>,
}

#[no_mangle]
pub extern "C" fn ll_new(sample_rate: f32) -> *mut Instance {
    Box::into_raw(Box::new(Instance {
        chain: Chain::new(sample_rate),
        left: vec![0.0; MAX_BLOCK],
        right: vec![0.0; MAX_BLOCK],
    }))
}

/// # Safety
/// `p` must come from `ll_new` and not be used afterwards.
#[no_mangle]
pub unsafe extern "C" fn ll_free(p: *mut Instance) {
    if !p.is_null() {
        drop(Box::from_raw(p));
    }
}

/// Pointer to the channel buffer (0 = left, 1 = right), MAX_BLOCK floats.
///
/// # Safety
/// `p` must be a live instance.
#[no_mangle]
pub unsafe extern "C" fn ll_buffer(p: *mut Instance, channel: u32) -> *mut f32 {
    let inst = &mut *p;
    if channel == 0 {
        inst.left.as_mut_ptr()
    } else {
        inst.right.as_mut_ptr()
    }
}

/// # Safety
/// `p` must be a live instance.
#[no_mangle]
pub unsafe extern "C" fn ll_process(p: *mut Instance, frames: u32) {
    let inst = &mut *p;
    let n = (frames as usize).min(MAX_BLOCK);
    inst.chain
        .process(&mut inst.left[..n], &mut inst.right[..n]);
}

/// # Safety
/// `p` must be a live instance.
#[no_mangle]
pub unsafe extern "C" fn ll_set_param(p: *mut Instance, id: u32, value: f32) {
    if let Some(param) = Param::from_u32(id) {
        (*p).chain.set_param(param, value);
    }
}

/// # Safety
/// `p` must be a live instance.
#[no_mangle]
pub unsafe extern "C" fn ll_meter(p: *mut Instance, id: u32) -> f32 {
    let m = match id {
        0 => Meter::LevelerGainDb,
        1 => Meter::LowGrDb,
        2 => Meter::LowMidGrDb,
        3 => Meter::HighMidGrDb,
        4 => Meter::HighGrDb,
        5 => Meter::LimiterGrDb,
        6 => Meter::InputLufs,
        7 => Meter::OutputLufs,
        _ => return 0.0,
    };
    (*p).chain.meter(m)
}

/// # Safety
/// `p` must be a live instance.
#[no_mangle]
pub unsafe extern "C" fn ll_latency(p: *mut Instance) -> u32 {
    (*p).chain.latency() as u32
}
