# Offline push-to-talk dictation using Windows System.Speech. No API key, no
# network. Spawned by windowsSpeech.ts on push-to-talk press.
#
# Audio arrives as raw PCM16 mono 16kHz on STDIN, captured by the app's own
# Chromium microphone pipeline (getUserMedia). We deliberately do NOT open the
# microphone here: SAPI's "default audio device" follows the legacy Speech
# control panel settings and on many machines delivers pure silence, while
# Chromium reliably picks the right device and applies echo cancellation and
# noise suppression. Stdin closing is the stop signal: we flush whatever audio
# is still buffered, emit the final phrases, and exit.
#
# Output protocol (stdout): READY, then PHRASE:<text> per finalized phrase,
# then DONE on exit. ERR:<reason> on fatal init errors.
#
# -Culture selects the recognizer language (e.g. nl-NL) when that Windows speech
# language pack is installed; falls back to the system default recognizer.
#
# IMPORTANT: this script uses the SYNCHRONOUS Recognize() pump instead of
# RecognizeAsync + Register-ObjectEvent. PowerShell only runs event subscriber
# actions when its main thread is idle, so the async pattern silently never
# emits phrases.

param(
    [string]$Culture = ""
)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Speech

# SetInputToAudioStream demands a seekable stream, but stdin is a pipe. This
# wrapper fakes seekability (the recognizer only reads forward in practice) —
# the standard workaround for feeding live audio into System.Speech.
Add-Type -TypeDefinition @"
using System;
using System.IO;
public class FakeSeekableStream : Stream {
    private readonly Stream inner;
    private long position;
    public FakeSeekableStream(Stream inner) { this.inner = inner; }
    public override bool CanRead { get { return true; } }
    public override bool CanSeek { get { return true; } }
    public override bool CanWrite { get { return false; } }
    public override long Length { get { return long.MaxValue; } }
    public override long Position { get { return position; } set { } }
    public override int Read(byte[] buffer, int offset, int count) {
        // Pipes deliver partial reads; the speech engine treats a short read as
        // end-of-stream. Block until the requested count is filled (or real EOF).
        int total = 0;
        while (total < count) {
            int bytesRead = inner.Read(buffer, offset + total, count - total);
            if (bytesRead == 0) break;
            total += bytesRead;
        }
        position += total;
        return total;
    }
    public override long Seek(long offset, SeekOrigin origin) { return position; }
    public override void SetLength(long value) { }
    public override void Write(byte[] buffer, int offset, int count) { throw new NotSupportedException(); }
    public override void Flush() { }
}
"@

try {
    $recognizer = $null
    if ($Culture -ne "") {
        try {
            $cultureInfo = New-Object System.Globalization.CultureInfo($Culture)
            $recognizer = New-Object System.Speech.Recognition.SpeechRecognitionEngine($cultureInfo)
        } catch {
            # Requested culture not installed — fall back to the default below.
            $recognizer = $null
        }
    }
    if ($null -eq $recognizer) {
        $recognizer = New-Object System.Speech.Recognition.SpeechRecognitionEngine
    }
} catch {
    [Console]::Out.WriteLine("ERR:no-recognizer")
    [Console]::Out.Flush()
    exit 1
}

# Free-form dictation grammar (general speech, not a fixed command set).
$recognizer.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))

# Finalize a phrase quickly once the speaker pauses.
$recognizer.EndSilenceTimeout = [TimeSpan]::FromMilliseconds(300)

# Read PCM16 mono 16kHz straight from stdin.
try {
    $audioFormat = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(
        16000,
        [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen,
        [System.Speech.AudioFormat.AudioChannel]::Mono
    )
    $stdinStream = New-Object FakeSeekableStream([Console]::OpenStandardInput())
    $recognizer.SetInputToAudioStream($stdinStream, $audioFormat)
} catch {
    [Console]::Out.WriteLine("ERR:no-audio-stream")
    [Console]::Out.Flush()
    exit 1
}

[Console]::Out.WriteLine("READY")
[Console]::Out.Flush()

# Main pump. For STREAM input Recognize() must be called WITHOUT a timeout:
# sliced calls (Recognize(300ms)) abort and discard in-progress audio between
# slices, so nothing ever gets recognized. The blocking call waits for a full
# phrase (or end of stream) — silence while the user holds the key just keeps
# it waiting, which is exactly right. The loop ends when the stream does:
# Recognize() then throws or returns instant nulls (the fast-null streak
# detects that); the parent also force-kills us after a grace period.
$instantNullStreak = 0
while ($true) {
    $sliceStartedAt = [DateTime]::UtcNow
    try {
        $result = $recognizer.Recognize()
    } catch {
        break  # end of audio stream
    }
    if ($null -ne $result -and $result.Text) {
        [Console]::Out.WriteLine("PHRASE:" + $result.Text)
        [Console]::Out.Flush()
        $instantNullStreak = 0
    } else {
        # A null that returned immediately (no audio consumed) means the stream
        # is exhausted; a slow null is a rejected/unclear phrase mid-stream.
        $elapsedMs = ([DateTime]::UtcNow - $sliceStartedAt).TotalMilliseconds
        if ($elapsedMs -lt 100) {
            $instantNullStreak++
            if ($instantNullStreak -ge 3) { break }
        } else {
            $instantNullStreak = 0
        }
    }
}

$recognizer.Dispose()

[Console]::Out.WriteLine("DONE")
[Console]::Out.Flush()
