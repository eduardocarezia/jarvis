// Live mode (a Gemini Live call): the mic goes out as raw audio instead of to the recogniser. While a call is open
// ({"cmd":"live_capture","on":true}) the mic streams {"type":"pcm","data":<base64>,"vad":<0..1>} lines: 16 kHz, 16-bit
// little-endian, mono, denoised in-process with Xiph RNNoise (nnnoiseless 48 kHz neural network) + smooth neural VAD gate.
// Apple's voice processing (echo cancellation) is on for this mic only, so Jarvis's own voice
// from the speakers doesn't count as you cutting in. Takes and the wake word never use voice processing.
import AVFoundation
import CoreAudio
import Foundation

/// Thread-safe shared RNNoise settings updated via {"cmd":"rnnoise","on":true|false,"threshold":0.65}.
final class RNNoiseConfig {
    static let shared = RNNoiseConfig()
    private let lock = NSLock()
    private var _enabled: Bool = true
    private var _threshold: Float = 0.65

    func snapshot() -> (enabled: Bool, threshold: Float) {
        lock.lock()
        let out = (_enabled, _threshold)
        lock.unlock()
        return out
    }

    func update(enabled: Bool? = nil, threshold: Float? = nil) {
        lock.lock()
        if let enabled { _enabled = enabled }
        if let threshold, threshold.isFinite { _threshold = min(1.0, max(0.0, threshold)) }
        lock.unlock()
    }
}

/// Real-time 48 kHz RNNoise (nnnoiseless) neural denoiser + smooth neural VAD gate.
/// Accepts arbitrary input sample rates and channel layouts, downmixes cleanly to mono,
/// resamples to 48 kHz, runs 480-sample (10 ms) frames through Xiph RNNoise's GRU network,
/// and applies a smooth VAD gate with ~250 ms release hangover so word endings stay natural
/// while fans, keyboard clicks, and breathing are attenuated to clean silence.
final class RNNoiseFilter {
    static let sampleRate: Double = 48000
    static let frameSize: Int = 480
    static let format48k = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 48000, channels: 1, interleaved: false)!

    private var state: UnsafeMutableRawPointer?
    var enabled: Bool
    var threshold: Float
    let gateEnabled: Bool
    let hangoverFrames: Int
    let releaseRampFrames: Int
    let onsetFrames: Int
    let holdThresholdRatio: Float
    let thresholdScale: Float
    let followSharedConfig: Bool

    private var inputRate: Double = 0
    private var monoFormat: AVAudioFormat?
    private var to48k: AVAudioConverter?
    private var pending: [Float] = []
    private var frameScratch = [Float](repeating: 0, count: RNNoiseFilter.frameSize)
    private var onsetStreak: Int = 0
    private var hangoverLeft: Int = 0
    private var currentGain: Float = 0.0
    private(set) var lastVad: Float = 0.0

    init(
        enabled: Bool = true,
        threshold: Float = 0.65,
        gateEnabled: Bool = true,
        hangoverFrames: Int = 25, // 25 * 10 ms = 250 ms smooth release hangover
        releaseRampFrames: Int = 10, // final 100 ms fades smoothly to silence
        onsetFrames: Int = 4, // 4 * 10 ms = 40 ms sustained speech before opening closed gate (blocks 10-30 ms clicks)
        holdThresholdRatio: Float = 0.72, // Schmitt-trigger hold ratio once gate is open
        thresholdScale: Float = 1.0,
        followSharedConfig: Bool = false
    ) {
        self.enabled = enabled
        self.threshold = min(1.0, max(0.0, threshold))
        self.gateEnabled = gateEnabled
        self.hangoverFrames = max(0, hangoverFrames)
        self.releaseRampFrames = max(1, min(releaseRampFrames, max(1, hangoverFrames)))
        self.onsetFrames = max(1, onsetFrames)
        self.holdThresholdRatio = min(1.0, max(0.3, holdThresholdRatio))
        self.thresholdScale = thresholdScale
        self.followSharedConfig = followSharedConfig
        self.state = jarvis_rnnoise_create()
        self.pending.reserveCapacity(RNNoiseFilter.frameSize * 4)
    }

    deinit {
        if let st = state {
            jarvis_rnnoise_destroy(st)
            state = nil
        }
    }

    func reset() {
        pending.removeAll(keepingCapacity: true)
        onsetStreak = 0
        hangoverLeft = 0
        currentGain = 0.0
        lastVad = 0.0
        if let st = state {
            jarvis_rnnoise_destroy(st)
        }
        state = jarvis_rnnoise_create()
    }

    private func syncConfig() -> (enabled: Bool, threshold: Float) {
        if followSharedConfig {
            let snap = RNNoiseConfig.shared.snapshot()
            enabled = snap.enabled
            threshold = min(1.0, max(0.0, snap.threshold * thresholdScale))
        }
        return (enabled, threshold)
    }

    /// Downmixes multi-channel float32 audio (including discrete macOS mic layouts) to mono float32 at 48 kHz.
    private func mixToMono48k(_ buffer: AVAudioPCMBuffer) -> [Float] {
        let frames = Int(buffer.frameLength)
        let channels = Int(buffer.format.channelCount)
        guard frames > 0, channels > 0, let src = buffer.floatChannelData else { return [] }
        let rate = buffer.format.sampleRate

        if abs(rate - Self.sampleRate) < 1.0 {
            var mono = [Float](repeating: 0, count: frames)
            if channels == 1 {
                let ch0 = src[0]
                for i in 0 ..< frames { mono[i] = ch0[i] }
            } else {
                let inv = 1.0 / Float(channels)
                for i in 0 ..< frames {
                    var sum: Float = 0
                    for c in 0 ..< channels { sum += src[c][i] }
                    mono[i] = sum * inv
                }
            }
            return mono
        }

        if abs(inputRate - rate) >= 1.0 || monoFormat == nil || to48k == nil {
            inputRate = rate
            monoFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: rate, channels: 1, interleaved: false)
            to48k = monoFormat.flatMap { AVAudioConverter(from: $0, to: Self.format48k) }
        }
        guard let mFmt = monoFormat, let conv = to48k,
              let monoBuf = AVAudioPCMBuffer(pcmFormat: mFmt, frameCapacity: buffer.frameLength),
              let dst = monoBuf.floatChannelData?[0] else { return [] }
        monoBuf.frameLength = buffer.frameLength
        if channels == 1 {
            let ch0 = src[0]
            for i in 0 ..< frames { dst[i] = ch0[i] }
        } else {
            let inv = 1.0 / Float(channels)
            for i in 0 ..< frames {
                var sum: Float = 0
                for c in 0 ..< channels { sum += src[c][i] }
                dst[i] = sum * inv
            }
        }

        let room = AVAudioFrameCount(Double(frames) * Self.sampleRate / max(rate, 1.0)) + 64
        guard let outBuf = AVAudioPCMBuffer(pcmFormat: Self.format48k, frameCapacity: room) else { return [] }
        var given = false
        var err: NSError?
        conv.convert(to: outBuf, error: &err) { _, status in
            if given { status.pointee = .noDataNow; return nil }
            given = true
            status.pointee = .haveData
            return monoBuf
        }
        guard err == nil, outBuf.frameLength > 0, let outPtr = outBuf.floatChannelData?[0] else { return [] }
        let outN = Int(outBuf.frameLength)
        var resampled = [Float](repeating: 0, count: outN)
        for i in 0 ..< outN { resampled[i] = outPtr[i] }
        return resampled
    }

    /// Processes mono 48 kHz float32 samples in [-1.0, 1.0] in 480-sample frames.
    /// Returns denoised/gated samples (multiple of 480), peak neural VAD probability,
    /// active speech ratio in [0, 1] (frames where the hysteresis gate was open), and frames processed.
    func processSamples48k(_ samples: [Float]) -> (samples: [Float], peakVad: Float, activeRatio: Float, framesProcessed: Int) {
        let cfg = syncConfig()
        guard cfg.enabled, let st = state else {
            return (samples, 0.0, 0.0, 0)
        }
        guard !samples.isEmpty else { return ([], lastVad, 0.0, 0) }
        pending.append(contentsOf: samples)

        let nFrames = pending.count / Self.frameSize
        guard nFrames > 0 else { return ([], lastVad, 0.0, 0) }

        var out = [Float](repeating: 0, count: nFrames * Self.frameSize)
        var peakVad: Float = 0.0
        var activeFrames: Int = 0
        let th = cfg.threshold
        let holdTh = th * holdThresholdRatio

        for f in 0 ..< nFrames {
            let base = f * Self.frameSize
            for i in 0 ..< Self.frameSize {
                frameScratch[i] = pending[base + i] * 32768.0
            }
            let vad = frameScratch.withUnsafeMutableBufferPointer { ptr -> Float in
                guard let addr = ptr.baseAddress else { return 0.0 }
                return jarvis_rnnoise_process(st, addr)
            }
            let cleanVad = vad.isFinite ? min(1.0, max(0.0, vad)) : 0.0
            lastVad = cleanVad
            if cleanVad > peakVad { peakVad = cleanVad }

            let targetGain: Float
            if !gateEnabled {
                targetGain = 1.0
                if cleanVad >= th { activeFrames += 1 }
            } else if hangoverLeft > 0 {
                // Gate is already open: use Schmitt-trigger hold threshold so soft consonants keep flowing.
                if cleanVad >= holdTh {
                    hangoverLeft = hangoverFrames
                    targetGain = 1.0
                    activeFrames += 1
                } else {
                    hangoverLeft -= 1
                    if hangoverLeft >= releaseRampFrames {
                        targetGain = 1.0
                    } else {
                        targetGain = Float(hangoverLeft) / Float(releaseRampFrames)
                    }
                    if hangoverLeft == 0 { onsetStreak = 0 }
                }
            } else if cleanVad >= th {
                // Gate is closed: require `onsetFrames` consecutive speech frames to reject 10-30 ms clicks/knocks.
                onsetStreak += 1
                if onsetStreak >= onsetFrames {
                    hangoverLeft = hangoverFrames
                    targetGain = 1.0
                    activeFrames += 1
                } else {
                    targetGain = 0.0
                }
            } else {
                onsetStreak = 0
                targetGain = 0.0
            }

            let fromGain = currentGain
            if fromGain == 0.0 && targetGain == 0.0 {
                // Output exact digital silence while gated closed so no residual quantization noise reaches remote VAD.
                currentGain = 0.0
                continue
            }
            // Fast 5 ms attack when voice starts so initial consonants stay crisp; smooth 10 ms release on close.
            let rampLen = targetGain > fromGain ? (Self.frameSize / 2) : Self.frameSize
            let invScale: Float = 1.0 / 32768.0
            for i in 0 ..< Self.frameSize {
                let g: Float
                if fromGain == targetGain {
                    g = targetGain
                } else if i < rampLen {
                    let t = Float(i + 1) / Float(rampLen)
                    g = fromGain + (targetGain - fromGain) * t
                } else {
                    g = targetGain
                }
                let v = frameScratch[i] * invScale * g
                out[base + i] = min(1.0, max(-1.0, v))
            }
            currentGain = targetGain
        }

        let consumed = nFrames * Self.frameSize
        if consumed == pending.count {
            pending.removeAll(keepingCapacity: true)
        } else {
            pending.removeFirst(consumed)
        }
        let activeRatio = Float(activeFrames) / Float(nFrames)
        return (out, peakVad, activeRatio, nFrames)
    }

    /// Processes an incoming mic AVAudioPCMBuffer and returns a 48 kHz mono float32 denoised buffer + peak VAD + active ratio.
    /// When RNNoise is disabled, returns the original buffer with vad = nil and active = nil.
    /// When enabled and waiting to fill the next 480-sample frame, returns (nil, nil, nil).
    func processBufferWithMetrics(_ buffer: AVAudioPCMBuffer) -> (buffer: AVAudioPCMBuffer?, vad: Float?, active: Float?) {
        let cfg = syncConfig()
        guard cfg.enabled else { return (buffer, nil, nil) }
        let mono48k = mixToMono48k(buffer)
        guard !mono48k.isEmpty else { return (nil, nil, nil) }
        let res = processSamples48k(mono48k)
        guard res.framesProcessed > 0, !res.samples.isEmpty else { return (nil, nil, nil) }
        let count = AVAudioFrameCount(res.samples.count)
        guard let outBuf = AVAudioPCMBuffer(pcmFormat: Self.format48k, frameCapacity: count),
              let dst = outBuf.floatChannelData?[0] else { return (nil, nil, nil) }
        outBuf.frameLength = count
        res.samples.withUnsafeBufferPointer { src in
            if let base = src.baseAddress {
                dst.update(from: base, count: res.samples.count)
            }
        }
        return (outBuf, res.peakVad, res.activeRatio)
    }

    func processBuffer(_ buffer: AVAudioPCMBuffer) -> (buffer: AVAudioPCMBuffer?, vad: Float?) {
        let res = processBufferWithMetrics(buffer)
        return (res.buffer, res.vad)
    }
}

/// Converts mic buffers (any rate, float, any channel count) to the Live call's 16 kHz 16-bit mono PCM,
/// optionally running through RNNoise neural noise suppression + smooth VAD gate first.
final class LivePCM {
    static let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true)!
    private let converter: AVAudioConverter
    private let converter48k: AVAudioConverter
    private let mono: AVAudioFormat
    let rnnoise: RNNoiseFilter?

    init?(from input: AVAudioFormat, rnnoise: RNNoiseFilter? = nil) {
        // The channels are averaged here, not by the converter: mics report a discrete layout (the built-in one 3
        // channels, 9 with voice processing on) and AVAudioConverter's downmix turns that into silence.
        guard input.commonFormat == .pcmFormatFloat32, !input.isInterleaved || input.channelCount == 1,
              let m = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: input.sampleRate, channels: 1, interleaved: false),
              let c = AVAudioConverter(from: m, to: Self.format),
              let c48 = AVAudioConverter(from: RNNoiseFilter.format48k, to: Self.format) else { return nil }
        mono = m
        converter = c
        converter48k = c48
        self.rnnoise = rnnoise
    }

    /// The buffer's channels averaged into one.
    private func mixed(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        let n = Int(buffer.format.channelCount), frames = Int(buffer.frameLength)
        guard let src = buffer.floatChannelData, let out = AVAudioPCMBuffer(pcmFormat: mono, frameCapacity: buffer.frameLength),
              let dst = out.floatChannelData?[0] else { return nil }
        out.frameLength = buffer.frameLength
        for i in 0 ..< frames {
            var sum: Float = 0
            for c in 0 ..< n { sum += src[c][i] }
            dst[i] = sum / Float(n)
        }
        return out
    }

    private func resampleTo16kInt16(_ monoBuffer: AVAudioPCMBuffer, using conv: AVAudioConverter) -> Data {
        let room = AVAudioFrameCount(Double(monoBuffer.frameLength) * Self.format.sampleRate / max(monoBuffer.format.sampleRate, 1.0)) + 64
        guard let out = AVAudioPCMBuffer(pcmFormat: Self.format, frameCapacity: room) else { return Data() }
        var given = false
        var error: NSError?
        conv.convert(to: out, error: &error) { _, status in
            if given { status.pointee = .noDataNow; return nil }
            given = true
            status.pointee = .haveData
            return monoBuffer
        }
        guard error == nil, out.frameLength > 0, let samples = out.int16ChannelData else { return Data() }
        return Data(bytes: samples[0], count: Int(out.frameLength) * MemoryLayout<Int16>.size)
    }

    /// One mic buffer in, its 16 kHz Int16 PCM bytes out (bypassing RNNoise if none attached or disabled).
    func convert(_ buffer: AVAudioPCMBuffer) -> Data {
        convertWithVAD(buffer).data
    }

    /// One mic buffer in, denoised 16 kHz Int16 PCM bytes + peak RNNoise neural VAD probability + active speech ratio out.
    /// `vad` and `active` are nil when RNNoise is not attached or is currently disabled.
    func convertWithMetrics(_ buffer: AVAudioPCMBuffer) -> (data: Data, vad: Float?, active: Float?) {
        if let filter = rnnoise {
            let (processed, vad, active) = filter.processBufferWithMetrics(buffer)
            if let vad {
                guard let clean48k = processed else { return (Data(), nil, nil) }
                return (resampleTo16kInt16(clean48k, using: converter48k), vad, active)
            }
            // If RNNoise is enabled but still buffering <480 samples, emit nothing yet.
            if processed == nil { return (Data(), nil, nil) }
        }
        guard let one = mixed(buffer) else { return (Data(), nil, nil) }
        return (resampleTo16kInt16(one, using: converter), nil, nil)
    }

    /// One mic buffer in, denoised 16 kHz Int16 PCM bytes + peak RNNoise neural VAD probability out.
    /// `vad` is nil when RNNoise is not attached or is currently disabled.
    func convertWithVAD(_ buffer: AVAudioPCMBuffer) -> (data: Data, vad: Float?) {
        let res = convertWithMetrics(buffer)
        return (res.data, res.vad)
    }

    static func message(_ pcm: Data, vad: Float? = nil, active: Float? = nil) -> [String: Any] {
        var msg: [String: Any] = ["type": "pcm", "data": pcm.base64EncodedString()]
        if let vad, vad.isFinite {
            let clamped = min(1.0, max(0.0, vad))
            msg["vad"] = Double((clamped * 1000).rounded()) / 1000.0
        }
        if let active, active.isFinite {
            let clamped = min(1.0, max(0.0, active))
            msg["active"] = Double((clamped * 1000).rounded()) / 1000.0
        }
        return msg
    }
}

/// The Live call's mic: its own engine with voice processing + RNNoise neural noise filter,
/// closed when the call ends so takes get a plain one back.
final class LiveMic {
    private var engine: AVAudioEngine?
    var running: Bool { engine != nil }

    enum Access { case open, ask, refused }
    /// What the call does with the mic permission it finds.
    static func access(_ status: AVAuthorizationStatus) -> Access {
        switch status {
        case .authorized: return .open
        // Never asked, or an update re-signed ad hoc so the old grant no longer matches (macOS reports that as
        // never asked while Settings still shows Jarvis on): ask, which shows the prompt and grants this build.
        case .notDetermined: return .ask
        default: return .refused
        }
    }

    /// Opens the mic (the picked one, else the usual fallbacks). Returns why it couldn't, or nil once it streams.
    func start() -> String? {
        if engine != nil { return nil }
        var problem = "no mic"
        for dev in InputDevice.tries(picked: InputDevice.picked(), current: InputDevice.current(), builtIn: InputDevice.builtIn()) {
            let eng = AVAudioEngine()
            let input = eng.inputNode
            if let dev, !InputDevice.use(dev, on: input) { continue }
            do {
                // Before reading the format: voice processing changes it.
                try input.setVoiceProcessingEnabled(true)
                if #available(macOS 14, *) {
                    // Don't turn down what's playing (Jarvis's own voice comes from the app, not this engine).
                    input.voiceProcessingOtherAudioDuckingConfiguration = .init(enableAdvancedDucking: false, duckingLevel: .min)
                }
            } catch {
                log("live mic: no echo cancellation on device \(dev ?? 0): \(error)")
            }
            let format = input.outputFormat(forBus: 0)
            let filter = RNNoiseFilter(gateEnabled: true, hangoverFrames: 25, followSharedConfig: true)
            guard format.sampleRate > 0, format.channelCount > 0, let pcm = LivePCM(from: format, rnnoise: filter) else { continue }
            input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
                let (data, vad, active) = pcm.convertWithMetrics(buffer)
                if !data.isEmpty { DispatchQueue.main.async { emit(LivePCM.message(data, vad: vad, active: active)) } }
            }
            do {
                eng.prepare()
                try eng.start()
                engine = eng
                let cfg = RNNoiseConfig.shared.snapshot()
                log("live mic: streaming 16 kHz PCM from \(Int(format.sampleRate)) Hz × \(format.channelCount) (rnnoise=\(cfg.enabled) th=\(String(format: "%.2f", cfg.threshold)))")
                return nil
            } catch {
                input.removeTap(onBus: 0)
                problem = "\(error)"
            }
        }
        return problem
    }

    func stop() {
        guard let eng = engine else { return }
        eng.inputNode.removeTap(onBus: 0)
        eng.stop()
        try? eng.inputNode.setVoiceProcessingEnabled(false)
        engine = nil
        log("live mic: closed")
    }
}
