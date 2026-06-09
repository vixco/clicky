// End-to-end audio loopback test: recognizer listens on the mic while Windows
// SAPI speaks a phrase through the speakers. If the mic hears the speakers,
// PHRASE lines must appear. Validates the synchronous-pump fix.
const { spawn } = require('child_process');

const rec = spawn('powershell.exe',
  ['-NoProfile','-ExecutionPolicy','Bypass','-File','dist/main/recognizer.ps1'],
  { windowsHide: true });

let out = '';
rec.stdout.setEncoding('utf8');
rec.stdout.on('data', d => { out += d; process.stdout.write('[rec] ' + d); });

rec.on('exit', code => {
  const phrases = out.split(/\r?\n/).filter(l => l.startsWith('PHRASE:'));
  console.log('---');
  console.log('exit:', code, '| READY:', out.includes('READY'), '| DONE:', out.includes('DONE'));
  console.log('phrases recognized:', phrases.length ? phrases.join(' | ') : '(none)');
});

// Wait for READY, then speak out loud via SAPI at max volume.
const waitReady = setInterval(() => {
  if (out.includes('READY')) {
    clearInterval(waitReady);
    const speak = spawn('powershell.exe', ['-NoProfile','-Command',
      `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.Volume = 100; $s.Rate = -1; $s.Speak('hello world testing one two three'); $s.Dispose()`],
      { windowsHide: true });
    speak.on('exit', () => {
      // Give the recognizer a moment to finalize, then send STOP.
      setTimeout(() => { try { rec.stdin.write('STOP\n'); } catch(e){} }, 700);
    });
  }
}, 200);

// Safety timeout
setTimeout(() => { try { rec.kill(); } catch(e){} }, 25000);
