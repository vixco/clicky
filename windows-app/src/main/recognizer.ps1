# Offline push-to-talk dictation using Windows System.Speech. No API key, no
# network. Spawned by windowsSpeech.ts on push-to-talk press; it streams each
# recognized phrase as "PHRASE:<text>" on stdout and stops when it reads "STOP"
# (or EOF) on stdin, then exits.
#
# -Culture selects the recognizer language (e.g. nl-NL) when that Windows speech
# language pack is installed; falls back to the system default recognizer.
#
# IMPORTANT: this script deliberately uses the SYNCHRONOUS Recognize() pump
# instead of RecognizeAsync + Register-ObjectEvent. PowerShell only runs event
# subscriber actions when its main thread is idle — and ours would be blocked on
# stdin — so the async pattern silently never emits phrases. The sync loop polls
# recognition in short slices and checks stdin between slices.

param(
    [string]$Culture = ""
)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Speech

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

try {
    $recognizer.SetInputToDefaultAudioDevice()
} catch {
    [Console]::Out.WriteLine("ERR:no-audio-device")
    [Console]::Out.Flush()
    exit 1
}

# Free-form dictation grammar (general speech, not a fixed command set).
$recognizer.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))

# Finalize a phrase quickly once the speaker pauses.
$recognizer.EndSilenceTimeout = [TimeSpan]::FromMilliseconds(300)

# Read stdin asynchronously so the recognition pump below never blocks on it.
$stdinReadTask = [Console]::In.ReadLineAsync()

[Console]::Out.WriteLine("READY")
[Console]::Out.Flush()

function Emit-RecognitionResult($recognitionResult) {
    if ($null -ne $recognitionResult -and $recognitionResult.Text) {
        [Console]::Out.WriteLine("PHRASE:" + $recognitionResult.Text)
        [Console]::Out.Flush()
    }
}

# Main pump: recognize in 200ms slices until the parent sends STOP (or stdin
# closes). Recognize() returns a finalized phrase, or $null on timeout.
while (-not $stdinReadTask.IsCompleted) {
    $result = $recognizer.Recognize([TimeSpan]::FromMilliseconds(200))
    Emit-RecognitionResult $result
}

# Key released: the user may have stopped talking mid-phrase. Give the engine a
# short flush window to finalize whatever audio is still buffered.
$flushDeadline = [DateTime]::UtcNow.AddMilliseconds(900)
while ([DateTime]::UtcNow -lt $flushDeadline) {
    $result = $recognizer.Recognize([TimeSpan]::FromMilliseconds(250))
    if ($null -ne $result -and $result.Text) {
        Emit-RecognitionResult $result
        # A finalized phrase arrived — anything after it would be a new phrase
        # the user didn't intend to send, so stop flushing.
        break
    }
}

$recognizer.Dispose()

[Console]::Out.WriteLine("DONE")
[Console]::Out.Flush()
