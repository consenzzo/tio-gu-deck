# keybridge.ps1 — carregado por server.js na inicialização.
# Compila os tipos [Kbd] (teclado) e [Win] (janelas) uma vez e entra em loop
# lendo comandos do stdin. Cada linha é um snippet PowerShell qualquer.

$ErrorActionPreference = 'Continue'

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class Kbd {
    [DllImport("user32.dll")]
    public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
}
public class Win {
    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")]
    public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")]
    public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")]
    public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")]
    public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("kernel32.dll")]
    public static extern uint GetCurrentThreadId();
}
// Mouse: roda de scroll (vertical/horizontal) e movimento do cursor.
// Usado pelos controles contínuos "scroll" e "XY pad".
// Usa SendInput (API moderna e mais confiável que o mouse_event legado) para
// roda de scroll e movimento do cursor.
public class Mouse {
    [StructLayout(LayoutKind.Sequential)]
    struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)]
    struct INPUT { public uint type; public MOUSEINPUT mi; }
    [DllImport("user32.dll", SetLastError = true)]
    static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
    [DllImport("user32.dll")]
    static extern bool SetCursorPos(int X, int Y);

    const uint MOVE   = 0x0001;     // MOUSEEVENTF_MOVE (relativo)
    const uint WHEEL  = 0x0800;     // MOUSEEVENTF_WHEEL (vertical)
    const uint HWHEEL = 0x1000;     // MOUSEEVENTF_HWHEEL (horizontal)
    // Botões
    const uint LDOWN = 0x0002, LUP = 0x0004;   // esquerdo
    const uint RDOWN = 0x0008, RUP = 0x0010;   // direito
    const uint MDOWN = 0x0020, MUP = 0x0040;   // meio
    const uint XDOWN = 0x0080, XUP = 0x0100;   // laterais (X1/X2)
    const uint XBUTTON1 = 0x0001, XBUTTON2 = 0x0002; // mouseData p/ botões laterais

    static void Send(uint flags, int dx, int dy, uint data) {
        var arr = new INPUT[1];
        arr[0].type = 0; // INPUT_MOUSE
        arr[0].mi.dx = dx; arr[0].mi.dy = dy; arr[0].mi.mouseData = data;
        arr[0].mi.dwFlags = flags; arr[0].mi.time = 0; arr[0].mi.dwExtraInfo = IntPtr.Zero;
        SendInput(1, arr, Marshal.SizeOf(typeof(INPUT)));
    }
    // delta em unidades de roda (120 = 1 "notch"). Positivo = rolar pra cima.
    public static void Wheel(int delta)  { Send(WHEEL,  0, 0, unchecked((uint)delta)); }
    public static void HWheel(int delta) { Send(HWHEEL, 0, 0, unchecked((uint)delta)); }
    // move o cursor de forma relativa (dx, dy em pixels)
    public static void MoveBy(int dx, int dy) { Send(MOVE, dx, dy, 0); }
    // move o cursor para uma posição absoluta na tela
    public static void MoveTo(int x, int y)   { SetCursorPos(x, y); }
    // clique (down+up) do botão indicado, na posição atual do cursor
    public static void Click(string btn) {
        switch (btn) {
            case "Left":   Send(LDOWN, 0, 0, 0);        Send(LUP, 0, 0, 0);        break;
            case "Right":  Send(RDOWN, 0, 0, 0);        Send(RUP, 0, 0, 0);        break;
            case "Middle": Send(MDOWN, 0, 0, 0);        Send(MUP, 0, 0, 0);        break;
            case "X1":     Send(XDOWN, 0, 0, XBUTTON1); Send(XUP, 0, 0, XBUTTON1); break;
            case "X2":     Send(XDOWN, 0, 0, XBUTTON2); Send(XUP, 0, 0, XBUTTON2); break;
        }
    }
}
// ---------------------------------------------------------------
// Áudio (soundboard): toca arquivos mp3/wav em segundo plano via MCI
// (winmm.dll::mciSendString). Suporta sobreposição, reinício e parada,
// e volume por reprodução (0..1000). Cada som ganha um alias único.
// ---------------------------------------------------------------
public class SdAudio {
    [DllImport("winmm.dll", CharSet = CharSet.Auto)]
    static extern int mciSendString(string cmd, System.Text.StringBuilder ret, int len, IntPtr hwnd);

    static int seq = 0;
    static readonly System.Collections.Generic.List<string> aliases = new System.Collections.Generic.List<string>();

    static string Mode(string alias) {
        var sb = new System.Text.StringBuilder(64);
        mciSendString("status " + alias + " mode", sb, sb.Capacity, IntPtr.Zero);
        return sb.ToString().Trim();
    }

    // Fecha aliases que já terminaram, mantendo a lista pequena.
    static void Reap() {
        for (int i = aliases.Count - 1; i >= 0; i--) {
            string m = Mode(aliases[i]);
            if (m != "playing" && m != "paused") {
                mciSendString("close " + aliases[i], null, 0, IntPtr.Zero);
                aliases.RemoveAt(i);
            }
        }
    }

    public static void StopAll() {
        foreach (string a in aliases) {
            mciSendString("stop " + a, null, 0, IntPtr.Zero);
            mciSendString("close " + a, null, 0, IntPtr.Zero);
        }
        aliases.Clear();
    }

    // mode: "play" (sobrepõe), "restart" (para tudo e toca), "stop" (só para).
    // volume: 0..1000 em unidades MCI, ou -1 para não alterar.
    public static string Play(string path, int volume, string mode) {
        Reap();
        if (mode == "stop") { StopAll(); return "stop"; }
        if (mode == "restart") StopAll();
        seq++;
        string alias = "sdsnd" + seq;
        int rc = mciSendString("open \"" + path + "\" alias " + alias, null, 0, IntPtr.Zero);
        if (rc != 0) rc = mciSendString("open \"" + path + "\" type mpegvideo alias " + alias, null, 0, IntPtr.Zero);
        if (rc != 0) rc = mciSendString("open \"" + path + "\" type waveaudio alias " + alias, null, 0, IntPtr.Zero);
        if (rc != 0) return "erro MCI " + rc;
        if (volume >= 0) {
            int v = volume; if (v > 1000) v = 1000;
            mciSendString("setaudio " + alias + " volume to " + v, null, 0, IntPtr.Zero);
        }
        mciSendString("play " + alias, null, 0, IntPtr.Zero);
        aliases.Add(alias);
        return "play " + alias;
    }
}
"@

Add-Type -AssemblyName System.Windows.Forms

# ---------------------------------------------------------------
# Core Audio API: controle de mute do microfone (dispositivo de captura padrão).
# Não existe VK nativo para mic mute no Windows — tem que ir via COM.
# ---------------------------------------------------------------
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

[Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioEndpointVolume {
    // Ordem EXATA da vtable (após IUnknown):
    // 0 RegisterControlChangeNotify, 1 UnregisterControlChangeNotify, 2 GetChannelCount,
    // 3 SetMasterVolumeLevel, 4 SetMasterVolumeLevelScalar,
    // 5 GetMasterVolumeLevel, 6 GetMasterVolumeLevelScalar,
    // 7 SetChannelVolumeLevel, 8 SetChannelVolumeLevelScalar,
    // 9 GetChannelVolumeLevel, 10 GetChannelVolumeLevelScalar,
    // 11 SetMute, 12 GetMute, ...
    int _a(); int _b(); int _c();
    int SetMasterVolumeLevel(float a, Guid b);
    int SetMasterVolumeLevelScalar(float a, Guid b);
    int GetMasterVolumeLevel(out float a);
    int GetMasterVolumeLevelScalar(out float a);
    int _d(); int _e(); int _f(); int _g();
    int SetMute([MarshalAs(UnmanagedType.Bool)] bool a, Guid b);
    int GetMute(out bool a);
}

[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDevice {
    int Activate(ref Guid id, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object o);
}

[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceEnumerator {
    int _a();
    int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice endpoint);
}

[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
class MMDeviceEnumeratorComObject { }

public class MicCtl {
    static IAudioEndpointVolume Get() {
        // dataFlow: 0=Render(speakers), 1=Capture(mic). role: 1=Multimedia.
        var enumer = new MMDeviceEnumeratorComObject() as IMMDeviceEnumerator;
        IMMDevice dev = null;
        Marshal.ThrowExceptionForHR(enumer.GetDefaultAudioEndpoint(1, 1, out dev));
        var iid = typeof(IAudioEndpointVolume).GUID;
        object o;
        Marshal.ThrowExceptionForHR(dev.Activate(ref iid, 7, IntPtr.Zero, out o));
        return (IAudioEndpointVolume)o;
    }
    public static bool Toggle() {
        var v = Get();
        bool m; v.GetMute(out m);
        v.SetMute(!m, Guid.Empty);
        return !m;
    }
    public static void Set(bool mute) { Get().SetMute(mute, Guid.Empty); }
    public static bool IsMuted() { bool m; Get().GetMute(out m); return m; }
    // Volume absoluto do microfone (escalar 0..1). Desmuta antes de ajustar,
    // para o controle sempre ter efeito audível. Usado por binds mic_volume.
    public static void SetScalar(float s) {
        if (s < 0) s = 0; if (s > 1) s = 1;
        var v = Get();
        v.SetMute(false, Guid.Empty);
        v.SetMasterVolumeLevelScalar(s, Guid.Empty);
    }
    public static float GetScalar() { float f; Get().GetMasterVolumeLevelScalar(out f); return f; }
}

// AudioCtl — mesma API do MicCtl, porém no dispositivo de REPRODUÇÃO padrão
// (alto-falantes/fones, dataFlow=0). Permite volume master absoluto e preciso
// direto da posição do fader/encoder, em vez de simular teclas de volume.
public class AudioCtl {
    static IAudioEndpointVolume Get() {
        // dataFlow: 0=Render(saída). role: 1=Multimedia.
        var enumer = new MMDeviceEnumeratorComObject() as IMMDeviceEnumerator;
        IMMDevice dev = null;
        Marshal.ThrowExceptionForHR(enumer.GetDefaultAudioEndpoint(0, 1, out dev));
        var iid = typeof(IAudioEndpointVolume).GUID;
        object o;
        Marshal.ThrowExceptionForHR(dev.Activate(ref iid, 7, IntPtr.Zero, out o));
        return (IAudioEndpointVolume)o;
    }
    // volume absoluto (escalar 0..1)
    public static void SetScalar(float s) { if (s < 0) s = 0; if (s > 1) s = 1; Get().SetMasterVolumeLevelScalar(s, Guid.Empty); }
    public static float GetScalar() { float f; Get().GetMasterVolumeLevelScalar(out f); return f; }
    public static bool Toggle() { var v = Get(); bool m; v.GetMute(out m); v.SetMute(!m, Guid.Empty); return !m; }
    public static void Set(bool mute) { Get().SetMute(mute, Guid.Empty); }
    public static bool IsMuted() { bool m; Get().GetMute(out m); return m; }
}
'@

# ---------------------------------------------------------------
# Brilho do monitor (absoluto 0-100) via WMI. Funciona em notebooks e monitores
# compatíveis com WmiMonitorBrightnessMethods (a maioria dos internos; muitos
# monitores externos só aceitam via DDC/CI e podem não responder).
# ---------------------------------------------------------------
function Set-Brightness {
    param([int]$Percent)
    if ($Percent -lt 0) { $Percent = 0 }
    if ($Percent -gt 100) { $Percent = 100 }
    try {
        $m = Get-CimInstance -Namespace root/wmi -ClassName WmiMonitorBrightnessMethods -ErrorAction Stop
        Invoke-CimMethod -InputObject $m -MethodName WmiSetBrightness -Arguments @{ Timeout = [uint32]1; Brightness = [byte]$Percent } | Out-Null
    } catch {
        Write-Host "[ctl-err] brilho: $($_.Exception.Message)"
    }
}

# ---------------------------------------------------------------
# Áudio (soundboard): toca/para arquivos de som via MCI ([SdAudio]).
#   -Mode 'play'    → toca (pode sobrepor a outros sons já tocando)
#   -Mode 'restart' → para tudo e toca este som do início
#   -Mode 'stop'    → para todos os sons
#   -Volume 0..1000 → volume desta reprodução (-1 = não mexe)
# ---------------------------------------------------------------
function Play-Audio {
    param([string]$Path, [int]$Volume = -1, [string]$Mode = 'play')
    if ($Mode -ne 'stop') {
        if ([string]::IsNullOrWhiteSpace($Path) -or -not (Test-Path -LiteralPath $Path)) {
            Write-Host "[audio] arquivo não encontrado: $Path"
            return
        }
    }
    try {
        $r = [SdAudio]::Play($Path, $Volume, $Mode)
        Write-Host "[audio] $r"
    } catch {
        Write-Host "[ctl-err] audio: $($_.Exception.Message)"
    }
}

function Stop-Audio {
    try { [SdAudio]::StopAll(); Write-Host "[audio] stop-all" }
    catch { Write-Host "[ctl-err] audio: $($_.Exception.Message)" }
}

# ---------------------------------------------------------------
# Brilho atual do monitor (0-100) via WMI. Espelha Set-Brightness.
# Retorna $null se o monitor não expõe WmiMonitorBrightness (comum em
# desktops com monitor externo só-DDC/CI).
# ---------------------------------------------------------------
function Get-Brightness {
    try {
        $b = Get-CimInstance -Namespace root/wmi -ClassName WmiMonitorBrightness -ErrorAction Stop
        if ($b -is [array]) { $b = $b[0] }
        if ($null -eq $b) { return $null }
        return [int]$b.CurrentBrightness
    } catch {
        return $null
    }
}

# ---------------------------------------------------------------
# Get-HostState — lê o estado atual do PC que É legível pelo Windows e
# emite UMA linha no stdout no formato:  __STATE__ <token> <json>
# O server.js correlaciona a resposta pelo token e devolve em /api/state.
#
# Campos (null quando indisponível):
#   volume     0..1   volume master do alto-falante (Core Audio)
#   muted      bool   alto-falante mutado?
#   micVolume  0..1   volume do microfone padrão (Core Audio)
#   micMuted   bool   microfone mutado?
#   brightness 0..100 brilho do monitor (WMI) ou null
#
# Cada leitura fica em try/catch isolado: se um subsistema falhar (ex.: sem
# dispositivo de captura), os demais campos ainda são preenchidos.
# ---------------------------------------------------------------
function Get-HostState {
    param([string]$Token = '')
    $spkVol = $null; $spkMute = $null; $micVol = $null; $micMute = $null; $bright = $null
    try { $spkVol  = [Math]::Round([double]([AudioCtl]::GetScalar()), 4) } catch {}
    try { $spkMute = [bool]([AudioCtl]::IsMuted()) } catch {}
    try { $micVol  = [Math]::Round([double]([MicCtl]::GetScalar()), 4) } catch {}
    try { $micMute = [bool]([MicCtl]::IsMuted()) } catch {}
    try { $bright  = Get-Brightness } catch {}
    $obj = [ordered]@{
        volume     = $spkVol
        muted      = $spkMute
        micVolume  = $micVol
        micMuted   = $micMute
        brightness = $bright
    }
    $json = $obj | ConvertTo-Json -Compress
    Write-Host ("__STATE__ " + $Token + " " + $json)
}

# ---------------------------------------------------------------
# Busca uma janela por: nome do processo (ex: 'obs64') OU pedaço do título
# (ex: 'NinjaTrader'). Retorna o HWND (IntPtr) ou [IntPtr]::Zero se nada.
# ---------------------------------------------------------------
function Find-Window {
    param([string]$Query)
    if ([string]::IsNullOrWhiteSpace($Query)) { return [IntPtr]::Zero }
    $q = $Query.Trim()
    # 1) Match por nome do processo (sem .exe)
    $proc = Get-Process | Where-Object {
        $_.MainWindowHandle -ne 0 -and (
            $_.ProcessName -like "*$q*" -or
            $_.MainWindowTitle -like "*$q*"
        )
    } | Select-Object -First 1
    if ($proc) { return $proc.MainWindowHandle }
    return [IntPtr]::Zero
}

# ---------------------------------------------------------------
# Traz uma janela para o foco usando o "attach thread input" trick.
# Windows normalmente bloqueia SetForegroundWindow vindo de um processo
# que não está em foco; anexar a input thread contorna isso.
# ---------------------------------------------------------------
function Focus-Window {
    param([IntPtr]$Hwnd)
    if ($Hwnd -eq [IntPtr]::Zero) { return $false }
    $fg = [Win]::GetForegroundWindow()
    if ($fg -eq $Hwnd) { return $true } # já em foco
    $fgProc = 0
    [Win]::GetWindowThreadProcessId($fg, [ref]$fgProc) | Out-Null
    $fgTid = [Win]::GetWindowThreadProcessId($fg, [ref]$fgProc)
    $myTid = [Win]::GetCurrentThreadId()
    [Win]::AttachThreadInput($myTid, $fgTid, $true) | Out-Null
    try {
        if ([Win]::IsIconic($Hwnd)) { [Win]::ShowWindow($Hwnd, 9) | Out-Null } # SW_RESTORE
        [Win]::SetForegroundWindow($Hwnd) | Out-Null
    } finally {
        [Win]::AttachThreadInput($myTid, $fgTid, $false) | Out-Null
    }
    return $true
}

# ---------------------------------------------------------------
# Dispara uma combinação de VKs para uma janela específica.
# Foca a janela → aguarda ~40ms → tap → aguarda ~40ms → restaura foco.
# ---------------------------------------------------------------
function Send-KeysToWindow {
    param([string]$Query, [int[]]$Vks)
    $prev = [Win]::GetForegroundWindow()
    $target = Find-Window -Query $Query
    if ($target -eq [IntPtr]::Zero) {
        Write-Host "[keybridge] janela não encontrada: $Query"
        return
    }
    Focus-Window -Hwnd $target | Out-Null
    Start-Sleep -Milliseconds 60
    # KEYDOWN em ordem
    foreach ($vk in $Vks) { [Kbd]::keybd_event([byte]$vk, 0, 0, [UIntPtr]::Zero) }
    # KEYUP em ordem inversa
    for ($i = $Vks.Length - 1; $i -ge 0; $i--) {
        [Kbd]::keybd_event([byte]$Vks[$i], 0, 2, [UIntPtr]::Zero)
    }
    Start-Sleep -Milliseconds 40
    # Restaura foco anterior
    if ($prev -ne [IntPtr]::Zero -and $prev -ne $target) {
        Focus-Window -Hwnd $prev | Out-Null
    }
}

# ---------------------------------------------------------------
# Lista janelas visíveis com título — usado pelo editor para popular
# um dropdown de janelas disponíveis.
# ---------------------------------------------------------------
function List-Windows {
    Get-Process |
        Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle } |
        Select-Object @{n='process';e={$_.ProcessName}}, @{n='title';e={$_.MainWindowTitle}} |
        ConvertTo-Json -Compress
}

Write-Host '__KBD_READY__'

# Loop de comandos
while ($null -ne ($line = [Console]::In.ReadLine())) {
    if ([string]::IsNullOrWhiteSpace($line)) { continue }
    try {
        Invoke-Expression $line
    } catch {
        Write-Host "[keybridge-err] $($_.Exception.Message)"
    }
}
