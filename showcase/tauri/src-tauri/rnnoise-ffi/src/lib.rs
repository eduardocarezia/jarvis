use std::ffi::c_void;
use std::slice;

use nnnoiseless::DenoiseState;

/// Number of 48 kHz mono samples processed per RNNoise frame (10 ms).
pub const FRAME_SIZE: usize = DenoiseState::FRAME_SIZE;

/// Allocates a new RNNoise denoiser state for 48 kHz mono audio (480 samples / 10 ms per frame).
#[no_mangle]
pub extern "C" fn jarvis_rnnoise_create() -> *mut c_void {
    let state: Box<DenoiseState<'static>> = DenoiseState::new();
    Box::into_raw(state) as *mut c_void
}

/// Frees a denoiser state previously returned by `jarvis_rnnoise_create`. Safe to call with NULL.
#[no_mangle]
pub unsafe extern "C" fn jarvis_rnnoise_destroy(state: *mut c_void) {
    if !state.is_null() {
        drop(Box::from_raw(state as *mut DenoiseState<'static>));
    }
}

/// Denoises 480 mono 48 kHz float samples in `[-32768.0, 32767.0]` in-place and returns the
/// RNNoise GRU voice-activity probability in `[0.0, 1.0]`.
#[no_mangle]
pub unsafe extern "C" fn jarvis_rnnoise_process(state: *mut c_void, pcm480: *mut f32) -> f32 {
    if state.is_null() || pcm480.is_null() {
        return 0.0;
    }
    let st = &mut *(state as *mut DenoiseState<'static>);
    let out = slice::from_raw_parts_mut(pcm480, FRAME_SIZE);
    let mut input = [0.0f32; FRAME_SIZE];
    input.copy_from_slice(out);
    let vad = st.process_frame(out, &input);
    for s in out.iter_mut() {
        if !s.is_finite() {
            *s = 0.0;
        }
    }
    if vad.is_finite() {
        vad.clamp(0.0, 1.0)
    } else {
        0.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rms(buf: &[f32]) -> f32 {
        let sum: f64 = buf.iter().map(|&x| (x as f64) * (x as f64)).sum();
        (sum / buf.len().max(1) as f64).sqrt() as f32
    }

    #[test]
    fn frame_size_is_480_at_48khz() {
        assert_eq!(FRAME_SIZE, 480);
    }

    #[test]
    fn null_pointers_are_safe() {
        unsafe {
            jarvis_rnnoise_destroy(std::ptr::null_mut());
            assert_eq!(jarvis_rnnoise_process(std::ptr::null_mut(), std::ptr::null_mut()), 0.0);
            let st = jarvis_rnnoise_create();
            assert!(!st.is_null());
            assert_eq!(jarvis_rnnoise_process(st, std::ptr::null_mut()), 0.0);
            jarvis_rnnoise_destroy(st);
        }
    }

    #[test]
    fn silence_stays_silent_with_low_vad() {
        unsafe {
            let st = jarvis_rnnoise_create();
            let mut frame = [0.0f32; FRAME_SIZE];
            let mut max_vad = 0.0f32;
            for _ in 0..30 {
                frame.fill(0.0);
                let vad = jarvis_rnnoise_process(st, frame.as_mut_ptr());
                max_vad = max_vad.max(vad);
                assert!(rms(&frame) < 1.0, "silence should stay near zero");
            }
            assert!(max_vad < 0.2, "silence VAD should be low, got {max_vad}");
            jarvis_rnnoise_destroy(st);
        }
    }

    #[test]
    fn broadband_noise_is_strongly_attenuated() {
        unsafe {
            let st = jarvis_rnnoise_create();
            // Deterministic broadband acoustic room/fan noise (1-pole pink/fan spectral tilt,
            // realistic microphone background hiss/fan rather than ultrasonic white fricative).
            let mut seed: u32 = 0x1234_5678;
            let mut prev = 0.0f32;
            let mut in_energy = 0.0f64;
            let mut out_energy = 0.0f64;
            let mut vad_sum = 0.0f64;
            let total_frames = 120; // 1.2 s
            let warmup = 30; // let RNNoise noise estimator adapt (300 ms)

            for f in 0..total_frames {
                let mut frame = [0.0f32; FRAME_SIZE];
                for s in frame.iter_mut() {
                    seed ^= seed << 13;
                    seed ^= seed >> 17;
                    seed ^= seed << 5;
                    let u = (seed as f32) / (u32::MAX as f32) * 2.0 - 1.0;
                    prev = 0.92 * prev + 0.08 * u;
                    *s = prev * 3000.0;
                }
                let frame_in_e: f64 = frame.iter().map(|&x| (x as f64) * (x as f64)).sum();
                let vad = jarvis_rnnoise_process(st, frame.as_mut_ptr());
                let frame_out_e: f64 = frame.iter().map(|&x| (x as f64) * (x as f64)).sum();
                if f >= warmup {
                    in_energy += frame_in_e;
                    out_energy += frame_out_e;
                    vad_sum += vad as f64;
                }
            }
            jarvis_rnnoise_destroy(st);

            let count = (total_frames - warmup) as f64;
            let avg_vad = vad_sum / count;
            let atten_db = 10.0 * (in_energy / out_energy.max(1e-9)).log10();
            assert!(
                atten_db > 15.0,
                "expected >15 dB broadband noise attenuation, got {atten_db:.2} dB"
            );
            assert!(
                avg_vad < 0.25,
                "expected low VAD on broadband noise, got {avg_vad:.3}"
            );
        }
    }

    #[test]
    fn speech_like_harmonic_signal_passes_with_high_vad() {
        unsafe {
            let st = jarvis_rnnoise_create();
            // Synthetic voiced speech-like formant signal (140 Hz fundamental + harmonics,
            // modulated at 3.5 Hz syllable rate) at ~-16 dBFS.
            let mut peak_vad = 0.0f32;
            let mut out_rms_sum = 0.0f64;
            let mut in_rms_sum = 0.0f64;
            let start = std::time::Instant::now();
            for f in 0..100 {
                let mut frame = [0.0f32; FRAME_SIZE];
                for i in 0..FRAME_SIZE {
                    let t = (f * FRAME_SIZE + i) as f32 / 48_000.0;
                    let f0 = 135.0 + 18.0 * (2.0 * std::f32::consts::PI * 2.2 * t).sin();
                    let env = 0.45 + 0.55 * (2.0 * std::f32::consts::PI * 3.5 * t).sin().abs();
                    let sig = 0.40 * (2.0 * std::f32::consts::PI * f0 * t).sin()
                        + 0.32 * (2.0 * std::f32::consts::PI * (f0 * 2.0) * t).sin()
                        + 0.24 * (2.0 * std::f32::consts::PI * (f0 * 3.0) * t).sin()
                        + 0.18 * (2.0 * std::f32::consts::PI * (f0 * 5.0) * t).sin()
                        + 0.12 * (2.0 * std::f32::consts::PI * (f0 * 8.0) * t).sin();
                    frame[i] = sig * env * 9000.0;
                }
                if f >= 15 {
                    in_rms_sum += rms(&frame) as f64;
                }
                let vad = jarvis_rnnoise_process(st, frame.as_mut_ptr());
                if f >= 15 {
                    out_rms_sum += rms(&frame) as f64;
                    peak_vad = peak_vad.max(vad);
                }
            }
            let elapsed = start.elapsed();
            jarvis_rnnoise_destroy(st);

            let ratio = out_rms_sum / in_rms_sum.max(1e-6);
            assert!(
                peak_vad > 0.5,
                "expected speech-like harmonic signal to achieve VAD > 0.5, got {peak_vad:.3}"
            );
            assert!(
                ratio > 0.3,
                "expected speech-like signal energy to pass through, got ratio {ratio:.3}"
            );
            assert!(
                elapsed.as_millis() < 2000,
                "100 frames (1 s audio) took too long: {elapsed:?}"
            );
        }
    }
}
