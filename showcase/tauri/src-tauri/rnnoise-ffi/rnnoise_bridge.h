#ifndef JARVIS_RNNOISE_BRIDGE_H
#define JARVIS_RNNOISE_BRIDGE_H

#ifdef __cplusplus
extern "C" {
#endif

/// Allocates a new RNNoise (48 kHz, 480-sample frame) denoiser state.
/// Must be freed with jarvis_rnnoise_destroy().
void* jarvis_rnnoise_create(void);

/// Frees a denoiser state returned by jarvis_rnnoise_create(). Safe to call with NULL.
void jarvis_rnnoise_destroy(void* state);

/// Processes 480 mono 48 kHz float32 samples in [-32768.0, 32767.0] in-place via
/// Xiph RNNoise (nnnoiseless). Returns the neural VAD speech probability in [0.0, 1.0].
float jarvis_rnnoise_process(void* state, float* pcm480);

#ifdef __cplusplus
}
#endif

#endif /* JARVIS_RNNOISE_BRIDGE_H */
