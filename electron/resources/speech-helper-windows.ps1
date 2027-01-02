# Windows dictation through the speech recognizer built into Windows (System.Speech): on this computer, offline, no key.
# A display language with no desktop recognizer tries speech-helper-windows-onecore.ps1 first: the newer Windows speech,
# which works only when Windows' online speech recognition setting is on (Windows then sends the audio to Microsoft).
# Same output as speech-helper.swift, one JSON object per line on stdout:
#   {"partial":true,"text":"..."}   while recognizing
#   {"partial":false,"text":"..."}  final result, then exit 0
#   {"error":"..."}                 then exit 1
# Commands arrive on stdin, one per line: "finish" ends the audio and sends the final result. stdin closing because the
# app is gone exits at once without one; the app stops a session by ending this process.
# -EndpointMs N finishes after N milliseconds without a changed transcript (calls); dictation leaves it 0.
# -Language is the app's own language setting ("es", "pt-br"): it is listened for instead of the display language, and
# with no recognizer for it the helper says so instead of listening in another language.
# -PcmInput reserves stdin for 16 kHz mono signed PCM. EOF finishes recognition.
param([int]$EndpointMs = 0, [string]$Language = '', [switch]$PcmInput)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

function Send-Line($line) {
  [Console]::Out.WriteLine(($line | ConvertTo-Json -Compress))
  [Console]::Out.Flush()
}

function Join-Text($left, $right) {
  if ($left -and $right) { return "$left $right" }
  if ($left) { return $left }
  return $right
}

try {
  Add-Type -AssemblyName System.Speech
} catch {
  Send-Line @{ error = 'speech-unavailable' }
  exit 1
}
# Throws (NullReferenceException) instead of returning an empty list when no desktop recognizer is registered, as
# for languages Windows only covers with its newer speech packs (Portuguese (Brazil)).
try {
  $installed = @([System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers())
} catch {
  $installed = @()
}
# The chosen language exactly first, then the same language in another region; $null when none is installed.
function Select-Recognizer($installed, [string]$name) {
  $exact = @($installed | Where-Object { $_.Culture.Name -eq $name })
  if ($exact.Count) { return $exact[0] }
  $base = ($name -split '-')[0]
  $same = @($installed | Where-Object { $_.Culture.TwoLetterISOLanguageName -eq $base })
  if ($same.Count) { return $same[0] }
  return $null
}

# The app's language, else the person's display language; then the newer Windows speech; then, only when the app has
# no language of its own, any installed recognizer.
$name = if ($Language) { $Language } else { [System.Globalization.CultureInfo]::CurrentUICulture.Name }
$recognizer = Select-Recognizer $installed $name
if (-not $recognizer) {
  # OneCore cannot take an audio stream. Never start it when a microphone was selected.
  if ($PcmInput) {
    Send-Line @{ error = 'microphone-choice' }
    exit 1
  }
  # Exit code 3: the newer speech cannot listen either and wrote nothing.
  $onecore = Join-Path $PSScriptRoot 'speech-helper-onecore.ps1'
  if (Test-Path -LiteralPath $onecore) {
    $pass = @{ EndpointMs = $EndpointMs }
    if ($Language) { $pass.Language = $Language }
    try {
      & $onecore @pass
    } catch {
      Send-Line @{ error = 'helper-exited' }
      exit 1
    }
    if ($LASTEXITCODE -ne 3) { exit $LASTEXITCODE }
  }
  if ($Language -or $installed.Count -eq 0) {
    Send-Line @{ error = 'speech-language-missing' }
    exit 1
  }
  $recognizer = $installed[0]
}

try {
  $engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine($recognizer)
  $engine.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))
  if ($PcmInput) {
    # System.Speech reads Length and Position even for live PCM. Only a zero-byte read ends the stream.
    Add-Type -TypeDefinition @'
using System;
using System.IO;
public sealed class SpeechPcmStream : Stream {
    private readonly Stream input = Console.OpenStandardInput();
    private long position;
    public override bool CanRead { get { return true; } }
    public override bool CanSeek { get { return false; } }
    public override bool CanWrite { get { return false; } }
    public override long Length { get { return long.MaxValue; } }
    public override long Position {
        get { return position; }
        set { if (value != position) throw new NotSupportedException(); }
    }
    public override long Seek(long offset, SeekOrigin origin) {
        if ((origin == SeekOrigin.Current && offset == 0) ||
            (origin == SeekOrigin.Begin && offset == position)) return position;
        throw new NotSupportedException();
    }
    public override int Read(byte[] buffer, int offset, int count) {
        int total = 0;
        while (total < count) {
            int read = input.Read(buffer, offset + total, count - total);
            if (read == 0) break;
            total += read;
            position += read;
        }
        return total;
    }
    public override void Flush() {}
    public override void SetLength(long length) { throw new NotSupportedException(); }
    public override void Write(byte[] buffer, int offset, int count) { throw new NotSupportedException(); }
    protected override void Dispose(bool disposing) {
        if (disposing) input.Dispose();
        base.Dispose(disposing);
    }
}
'@
    $format = [System.Speech.AudioFormat.SpeechAudioFormatInfo]::new(16000,
      [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen,
      [System.Speech.AudioFormat.AudioChannel]::Mono)
    $engine.SetInputToAudioStream([SpeechPcmStream]::new(), $format)
  } else {
    $engine.SetInputToDefaultAudioDevice()
  }
} catch {
  Send-Line @{ error = 'helper-start-failed' }
  exit 1
}

Register-ObjectEvent -InputObject $engine -EventName SpeechHypothesized -SourceIdentifier 'omb-heard' | Out-Null
Register-ObjectEvent -InputObject $engine -EventName SpeechRecognized -SourceIdentifier 'omb-recognized' | Out-Null
Register-ObjectEvent -InputObject $engine -EventName RecognizeCompleted -SourceIdentifier 'omb-completed' | Out-Null

if ($PcmInput) {
  Send-Line @{ pcmReady = $true }
} else {
  $commands = New-Object System.IO.StreamReader([Console]::OpenStandardInput())
  $command = $commands.ReadLineAsync()
}
$committed = ''
$shown = ''
$changedAt = [DateTime]::UtcNow
$finishing = $false
$engine.RecognizeAsync([System.Speech.Recognition.RecognizeMode]::Multiple)

while ($true) {
  foreach ($received in @(Get-Event)) {
    Remove-Event -EventIdentifier $received.EventIdentifier
    switch ($received.SourceIdentifier) {
      'omb-heard' {
        $text = Join-Text $committed $received.SourceEventArgs.Result.Text
        if ($text -ne $shown) {
          $shown = $text
          $changedAt = [DateTime]::UtcNow
          Send-Line @{ partial = $true; text = $text }
        }
      }
      'omb-recognized' {
        $committed = Join-Text $committed $received.SourceEventArgs.Result.Text
        $shown = $committed
        $changedAt = [DateTime]::UtcNow
        Send-Line @{ partial = $true; text = $committed }
      }
      'omb-completed' {
        if ($received.SourceEventArgs.Error) {
          Send-Line @{ error = 'helper-exited' }
          exit 1
        }
        Send-Line @{ partial = $false; text = $committed }
        exit 0
      }
    }
  }
  if (-not $PcmInput -and -not $finishing -and $command.IsCompleted) {
    $line = $null
    if (-not $command.IsFaulted) { $line = $command.Result }
    if ($null -eq $line) {
      $engine.RecognizeAsyncCancel()
      exit 0
    }
    if ($line.Trim() -eq 'finish') {
      $finishing = $true
      $engine.RecognizeAsyncStop()
    } else {
      $command = $commands.ReadLineAsync()
    }
  }
  if (-not $finishing -and $EndpointMs -gt 0 -and $shown -and ([DateTime]::UtcNow - $changedAt).TotalMilliseconds -ge $EndpointMs) {
    $finishing = $true
    if ($PcmInput) {
      Send-Line @{ pcmDone = $true }
    } else {
      $engine.RecognizeAsyncStop()
    }
  }
  Start-Sleep -Milliseconds 50
}
