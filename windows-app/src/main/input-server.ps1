# Persistent input-injection server. Spawned once by inputInjector.ts; reads one
# JSON command per stdin line and performs real mouse/keyboard input via the
# Win32 SendInput API. Replies "OK" (or "ERR:<reason>") per command on stdout.
#
# Commands:
#   {"op":"move","x":123,"y":456}          — physical screen pixels
#   {"op":"click","x":123,"y":456}         — move + left click
#   {"op":"dblclick","x":123,"y":456}      — move + double click
#   {"op":"type","text":"hello"}           — unicode text into focused control
#   {"op":"key","name":"enter"}            — enter | tab | escape | space
#   {"op":"ping"}                          — liveness check

$ErrorActionPreference = "Stop"

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Threading;

public static class ClickyInput {
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
    [DllImport("user32.dll")] static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    const uint MOUSEEVENTF_LEFTUP   = 0x0004;
    const uint KEYEVENTF_UNICODE    = 0x0004;
    const uint KEYEVENTF_KEYUP      = 0x0002;

    // Both input variants in one explicit union so the struct is the correct
    // size on x64 (the largest member, MOUSEINPUT, is 32 bytes). Getting this
    // wrong makes SendInput reject every event with ERROR_INVALID_PARAMETER.
    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }

    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }

    [StructLayout(LayoutKind.Explicit)]
    public struct INPUTUNION {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT { public uint type; public INPUTUNION u;
        public static INPUT Keyboard(ushort vk, ushort scan, uint flags) {
            INPUT input = new INPUT();
            input.type = 1; // INPUT_KEYBOARD
            input.u.ki = new KEYBDINPUT { wVk = vk, wScan = scan, dwFlags = flags, time = 0, dwExtraInfo = IntPtr.Zero };
            return input;
        }
    }

    static int SizeOfInput { get { return Marshal.SizeOf(typeof(INPUT)); } }

    public static void MoveTo(int x, int y) { SetCursorPos(x, y); }

    public static void Click(int x, int y) {
        SetCursorPos(x, y);
        Thread.Sleep(40);
        mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, UIntPtr.Zero);
        Thread.Sleep(25);
        mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, UIntPtr.Zero);
    }

    public static void DoubleClick(int x, int y) {
        Click(x, y);
        Thread.Sleep(80);
        mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, UIntPtr.Zero);
        Thread.Sleep(25);
        mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, UIntPtr.Zero);
    }

    public static void TypeText(string text) {
        foreach (char c in text) {
            INPUT[] down = new INPUT[] { INPUT.Keyboard(0, c, KEYEVENTF_UNICODE) };
            SendInput(1, down, SizeOfInput);
            INPUT[] up = new INPUT[] { INPUT.Keyboard(0, c, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP) };
            SendInput(1, up, SizeOfInput);
            Thread.Sleep(8);
        }
    }

    public static void PressVirtualKey(ushort vk) {
        INPUT[] down = new INPUT[] { INPUT.Keyboard(vk, 0, 0) };
        SendInput(1, down, SizeOfInput);
        INPUT[] up = new INPUT[] { INPUT.Keyboard(vk, 0, KEYEVENTF_KEYUP) };
        SendInput(1, up, SizeOfInput);
    }
}
"@

$virtualKeys = @{ "enter" = 0x0D; "tab" = 0x09; "escape" = 0x1B; "space" = 0x20 }

[Console]::Out.WriteLine("READY")
[Console]::Out.Flush()

while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $line = $line.Trim()
    if ($line -eq "") { continue }
    try {
        $cmd = $line | ConvertFrom-Json
        switch ($cmd.op) {
            "ping"     { }
            "move"     { [ClickyInput]::MoveTo([int]$cmd.x, [int]$cmd.y) }
            "click"    { [ClickyInput]::Click([int]$cmd.x, [int]$cmd.y) }
            "dblclick" { [ClickyInput]::DoubleClick([int]$cmd.x, [int]$cmd.y) }
            "type"     { [ClickyInput]::TypeText([string]$cmd.text) }
            "key"      {
                $vk = $virtualKeys[[string]$cmd.name]
                if ($null -eq $vk) { throw "unknown key: $($cmd.name)" }
                [ClickyInput]::PressVirtualKey([uint16]$vk)
            }
            default    { throw "unknown op: $($cmd.op)" }
        }
        [Console]::Out.WriteLine("OK")
    } catch {
        [Console]::Out.WriteLine("ERR:" + $_.Exception.Message)
    }
    [Console]::Out.Flush()
}
