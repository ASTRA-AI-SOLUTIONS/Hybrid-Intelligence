// aside-audio — captures meeting audio and transcribes it on this Mac.
//
// Two channels, each with its own on-device recognizer:
//   "them" = system audio (everything the Mac is playing: the other people)
//   "me"   = the microphone
//
// Output: one JSON object per line on stdout.
//   {"type":"status","state":"...", ...}
//   {"type":"partial","source":"them","text":"..."}   still being spoken
//   {"type":"final","source":"them","text":"..."}     settled
//   {"type":"error","message":"...", "code":"..."}
//
// The helper stops when stdin closes, so it can never outlive the app.
//
// Usage:
//   aside-audio [--locale en-US] [--no-mic]
//   aside-audio --file speech.aiff [--locale en-US]     (self-test: transcribe a file)
//   aside-audio --locales                               (list supported languages)

import AVFoundation
import CoreMedia
import Foundation
import ScreenCaptureKit
import Speech

// MARK: - JSON line output

let outputLock = NSLock()

func emit(_ object: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: object),
          var line = String(data: data, encoding: .utf8) else { return }
    line += "\n"
    outputLock.lock()
    FileHandle.standardOutput.write(line.data(using: .utf8)!)
    outputLock.unlock()
}

func fail(_ message: String, code: String = "fatal") -> Never {
    emit(["type": "error", "code": code, "message": message])
    exit(1)
}

// MARK: - One transcription channel

final class Channel: @unchecked Sendable {
    let source: String
    private let transcriber: SpeechTranscriber
    private let analyzer: SpeechAnalyzer
    private var targetFormat: AVAudioFormat!
    private var converter: AVAudioConverter?
    private var converterInput: AVAudioFormat?
    private var feed: AsyncStream<AnalyzerInput>.Continuation!
    private var resultsTask: Task<Void, Never>?
    private let lock = NSLock()

    init(source: String, locale: Locale) {
        self.source = source
        transcriber = SpeechTranscriber(
            locale: locale,
            transcriptionOptions: [],
            // fastResults trades a little accuracy for words arriving as they are spoken.
            reportingOptions: [.volatileResults, .fastResults],
            attributeOptions: [])
        analyzer = SpeechAnalyzer(
            modules: [transcriber],
            options: .init(priority: .userInitiated, modelRetention: .processLifetime))
    }

    var module: SpeechTranscriber { transcriber }

    func start() async throws {
        guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber]) else {
            throw NSError(domain: "aside", code: 1, userInfo: [
                NSLocalizedDescriptionKey: "No speech model is available for this language."])
        }
        targetFormat = format
        let (stream, continuation) = AsyncStream<AnalyzerInput>.makeStream()
        feed = continuation

        let source = self.source
        let results = transcriber.results
        resultsTask = Task {
            do {
                for try await result in results {
                    let text = String(result.text.characters)
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                    if text.isEmpty { continue }
                    emit(["type": result.isFinal ? "final" : "partial", "source": source, "text": text])
                }
            } catch {
                emit(["type": "error", "code": "recognizer", "source": source,
                      "message": error.localizedDescription])
            }
        }
        try await analyzer.start(inputSequence: stream)
    }

    /// Converts to the recognizer's format and queues the audio. Safe to call from any thread.
    func push(_ buffer: AVAudioPCMBuffer) {
        guard buffer.frameLength > 0 else { return }
        lock.lock()
        defer { lock.unlock() }

        if converterInput != buffer.format {
            converter = AVAudioConverter(from: buffer.format, to: targetFormat)
            converterInput = buffer.format
        }
        guard let converter else { return }

        let ratio = targetFormat.sampleRate / buffer.format.sampleRate
        let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 256
        guard let out = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: capacity) else { return }

        var handedOver = false
        var conversionError: NSError?
        converter.convert(to: out, error: &conversionError) { _, status in
            if handedOver {
                status.pointee = .noDataNow
                return nil
            }
            handedOver = true
            status.pointee = .haveData
            return buffer
        }
        if conversionError == nil, out.frameLength > 0 {
            feed.yield(AnalyzerInput(buffer: out))
        }
    }

    /// Flushes what is left and waits for the last results.
    func finish() async {
        feed.finish()
        try? await analyzer.finalizeAndFinishThroughEndOfInput()
        await resultsTask?.value
    }
}

// MARK: - Language model

func resolveLocale(_ identifier: String) async -> Locale {
    let wanted = Locale(identifier: identifier)
    if let match = await SpeechTranscriber.supportedLocale(equivalentTo: wanted) { return match }
    emit(["type": "status", "state": "locale-fallback", "requested": identifier, "using": "en-US"])
    if let english = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: "en-US")) {
        return english
    }
    fail("On-device speech recognition is not available on this Mac.", code: "speech-unavailable")
}

/// Downloads Apple's on-device speech model for the language if it is not installed yet.
func ensureModel(for modules: [any SpeechModule]) async {
    do {
        if let request = try await AssetInventory.assetInstallationRequest(supporting: modules) {
            emit(["type": "status", "state": "downloading-model"])
            try await request.downloadAndInstall()
        }
    } catch {
        fail("Could not install the speech model: \(error.localizedDescription)", code: "model")
    }
}

// MARK: - Live capture

final class Capture: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    let them: Channel
    let me: Channel?
    private var stream: SCStream?
    private let audioQueue = DispatchQueue(label: "aside.audio.system")
    private let micQueue = DispatchQueue(label: "aside.audio.mic")
    private let videoQueue = DispatchQueue(label: "aside.video.discard")

    init(them: Channel, me: Channel?) {
        self.them = them
        self.me = me
    }

    func start() async throws {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
        guard let display = content.displays.first else {
            throw NSError(domain: "aside", code: 2, userInfo: [
                NSLocalizedDescriptionKey: "No display found to capture audio from."])
        }
        let filter = SCContentFilter(display: display, excludingWindows: [])
        let config = SCStreamConfiguration()
        config.capturesAudio = true
        config.excludesCurrentProcessAudio = true
        config.sampleRate = 48_000
        config.channelCount = 1
        // Video is required by the API but unused: keep it as small and slow as allowed.
        config.width = 2
        config.height = 2
        config.minimumFrameInterval = CMTime(value: 1, timescale: 1)
        config.showsCursor = false
        if me != nil {
            config.captureMicrophone = true
        }

        let stream = SCStream(filter: filter, configuration: config, delegate: self)
        try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: videoQueue)
        try stream.addStreamOutput(self, type: .audio, sampleHandlerQueue: audioQueue)
        if me != nil {
            try stream.addStreamOutput(self, type: .microphone, sampleHandlerQueue: micQueue)
        }
        try await stream.startCapture()
        self.stream = stream
    }

    func stop() async {
        try? await stream?.stopCapture()
        stream = nil
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        switch type {
        case .audio:
            if let buffer = Self.pcmBuffer(from: sampleBuffer) { them.push(buffer) }
        case .microphone:
            if let buffer = Self.pcmBuffer(from: sampleBuffer) { me?.push(buffer) }
        default:
            break
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        emit(["type": "error", "code": "capture-stopped", "message": error.localizedDescription])
        exit(2)
    }

    static func pcmBuffer(from sampleBuffer: CMSampleBuffer) -> AVAudioPCMBuffer? {
        guard CMSampleBufferDataIsReady(sampleBuffer),
              let description = CMSampleBufferGetFormatDescription(sampleBuffer),
              let asbd = CMAudioFormatDescriptionGetStreamBasicDescription(description),
              let format = AVAudioFormat(streamDescription: asbd) else { return nil }
        let frames = AVAudioFrameCount(CMSampleBufferGetNumSamples(sampleBuffer))
        guard frames > 0, let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames) else { return nil }
        buffer.frameLength = frames
        let status = CMSampleBufferCopyPCMDataIntoAudioBufferList(
            sampleBuffer, at: 0, frameCount: Int32(frames), into: buffer.mutableAudioBufferList)
        return status == noErr ? buffer : nil
    }
}

// MARK: - Modes

func runFile(path: String, localeID: String) async {
    let locale = await resolveLocale(localeID)
    let channel = Channel(source: "them", locale: locale)
    await ensureModel(for: [channel.module])
    do {
        let file = try AVAudioFile(forReading: URL(fileURLWithPath: path))
        try await channel.start()
        emit(["type": "status", "state": "listening", "locale": locale.identifier, "mic": false])
        let chunk: AVAudioFrameCount = 4800
        while file.framePosition < file.length {
            guard let buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: chunk) else { break }
            try file.read(into: buffer, frameCount: chunk)
            if buffer.frameLength == 0 { break }
            channel.push(buffer)
        }
        await channel.finish()
        emit(["type": "status", "state": "stopped"])
        exit(0)
    } catch {
        fail("Could not transcribe the file: \(error.localizedDescription)", code: "file")
    }
}

func runLive(localeID: String, useMic: Bool) async {
    let locale = await resolveLocale(localeID)
    let them = Channel(source: "them", locale: locale)
    var me: Channel? = useMic ? Channel(source: "me", locale: locale) : nil
    await ensureModel(for: [them.module])

    do {
        try await them.start()
        try await me?.start()
    } catch {
        fail("Could not start speech recognition: \(error.localizedDescription)", code: "recognizer")
    }

    var capture = Capture(them: them, me: me)
    do {
        try await capture.start()
    } catch {
        // Most often the microphone is not allowed yet. System audio matters most, so retry without it.
        if me != nil {
            emit(["type": "error", "code": "mic-unavailable",
                  "message": "Microphone could not be captured (\(error.localizedDescription)). Continuing with meeting audio only."])
            me = nil
            capture = Capture(them: them, me: nil)
            do {
                try await capture.start()
            } catch {
                fail(error.localizedDescription, code: "screen-permission")
            }
        } else {
            fail(error.localizedDescription, code: "screen-permission")
        }
    }
    emit(["type": "status", "state": "listening", "locale": locale.identifier, "mic": me != nil])

    // Stop when the app closes our stdin (or quits).
    let live = capture
    let mine = me
    DispatchQueue.global().async {
        while FileHandle.standardInput.availableData.count > 0 {}
        Task {
            await live.stop()
            // Let the recognizers settle the sentence that was in progress, so its last words are kept.
            await them.finish()
            await mine?.finish()
            emit(["type": "status", "state": "stopped"])
            exit(0)
        }
    }
}

// MARK: - Entry

var localeID = "en-US"
var filePath: String?
var useMic = true
var listLocales = false

var arguments = Array(CommandLine.arguments.dropFirst())
while !arguments.isEmpty {
    let argument = arguments.removeFirst()
    switch argument {
    case "--locale": if !arguments.isEmpty { localeID = arguments.removeFirst() }
    case "--file": if !arguments.isEmpty { filePath = arguments.removeFirst() }
    case "--no-mic": useMic = false
    case "--locales": listLocales = true
    default: break
    }
}

signal(SIGPIPE, SIG_IGN)

Task {
    if listLocales {
        let locales = await SpeechTranscriber.supportedLocales.map { $0.identifier(.bcp47) }.sorted()
        emit(["type": "locales", "locales": locales])
        exit(0)
    } else if let filePath {
        await runFile(path: filePath, localeID: localeID)
    } else {
        await runLive(localeID: localeID, useMic: useMic)
    }
}

dispatchMain()
