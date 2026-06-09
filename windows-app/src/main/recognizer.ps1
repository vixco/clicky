# Offline push-to-talk dictation using Windows System.Speech. No API key, no
# network. Spawned by windowsSpeech.ts on push-to-talk press; it streams each
# recognized phrase as "PHRASE:<text>" on stdout and stops when it reads "STOP"
# (or EOF) on stdin, then exits.
#
# -Culture selects the recognizer language (e.g. nl-NL) when that Windows speech
# language pack is installed; falls back to the system default recognizer.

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

# Emit each finalized phrase immediately so the Node side can accumulate them.
Register-ObjectEvent -InputObject $recognizer -EventName SpeechRecognized -Action {
    $recognizedText = $Event.SourceEventArgs.Result.Text
    if ($recognizedText) {
        [Console]::Out.WriteLine("PHRASE:" + $recognizedText)
        [Console]::Out.Flush()
    }
} | Out-Null

$recognizer.RecognizeAsync([System.Speech.Recognition.RecognizeMode]::Multiple)

[Console]::Out.WriteLine("READY")
[Console]::Out.Flush()

# Block until the parent tells us to stop (or closes our stdin).
while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line -or $line -eq "STOP") { break }
}

# RecognizeAsyncStop finalizes any in-flight audio so the last phrase isn't lost.
$recognizer.RecognizeAsyncStop()
Start-Sleep -Milliseconds 150
$recognizer.Dispose()

[Console]::Out.WriteLine("DONE")
[Console]::Out.Flush()
