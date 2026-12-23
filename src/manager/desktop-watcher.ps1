param(
  [int]$ParentPid = 0,
  [int]$ScanIntervalMs = 1000,
  [string]$MatchRoot = "",
  [int]$SnapshotIntervalMs = 30000,
  [int]$TrackCodex = 1
)

$ErrorActionPreference = "Stop"
try {
  [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
} catch {
}

$source = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public class AgentBridgeWatcher
{
    private const uint TH32CS_SNAPPROCESS = 0x00000002;
    private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    private const uint SYNCHRONIZE = 0x00100000;
    private const uint WAIT_OBJECT_0 = 0;
    private const uint WAIT_TIMEOUT = 258;
    private static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct PROCESSENTRY32W
    {
        public uint dwSize;
        public uint cntUsage;
        public uint th32ProcessID;
        public IntPtr th32DefaultHeapID;
        public uint th32ModuleID;
        public uint cntThreads;
        public uint th32ParentProcessID;
        public int pcPriClassBase;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string szExeFile;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateToolhelp32Snapshot(uint dwFlags, uint th32ProcessID);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool Process32FirstW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool Process32NextW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool QueryFullProcessImageNameW(IntPtr hProcess, uint dwFlags, StringBuilder lpExeName, ref uint lpdwSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForMultipleObjects(uint nCount, IntPtr[] lpHandles, bool bWaitAll, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    private class TrackedProc
    {
        public uint Pid;
        public IntPtr Handle;
        public string Path;
        public string Kind;
        public string Name;
    }

    private static string NormalizePath(string value)
    {
        if (value == null) return "";
        string p = value.Trim();
        if (p.StartsWith(@"\\?\")) p = p.Substring(4);
        p = p.Replace('/', '\\');
        while (p.Length > 3 && p.EndsWith("\\")) p = p.Substring(0, p.Length - 1);
        return p.ToLowerInvariant();
    }

    private static bool IsInside(string root, string candidate)
    {
        if (root.Length == 0 || candidate.Length == 0) return false;
        if (candidate == root) return true;
        return candidate.StartsWith(root + "\\");
    }

    private static bool IsParentAlive(int parentPid)
    {
        if (parentPid <= 0) return true;
        IntPtr h = OpenProcess(SYNCHRONIZE, false, (uint)parentPid);
        if (h == IntPtr.Zero) return false;
        try
        {
            uint wait = WaitForSingleObject(h, 0);
            return wait == WAIT_TIMEOUT;
        }
        finally
        {
            CloseHandle(h);
        }
    }

    private static string QueryProcessPath(IntPtr handle)
    {
        StringBuilder sb = new StringBuilder(32768);
        uint size = (uint)sb.Capacity;
        if (QueryFullProcessImageNameW(handle, 0, sb, ref size)) return sb.ToString();
        return "";
    }

    private static Dictionary<uint, string> SnapshotProcesses()
    {
        Dictionary<uint, string> result = new Dictionary<uint, string>();
        IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snap == INVALID_HANDLE_VALUE || snap == IntPtr.Zero) return result;
        try
        {
            PROCESSENTRY32W entry = new PROCESSENTRY32W();
            entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W));
            if (Process32FirstW(snap, ref entry))
            {
                do
                {
                    string name = entry.szExeFile ?? "";
                    string lower = name.ToLowerInvariant();
                    if (lower == "chatgpt.exe" || lower == "codex.exe")
                    {
                        result[entry.th32ProcessID] = name;
                    }
                } while (Process32NextW(snap, ref entry));
            }
        }
        finally
        {
            CloseHandle(snap);
        }
        return result;
    }

    private static string EscapeJson(string value)
    {
        if (value == null) return "";
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < value.Length; i++)
        {
            char c = value[i];
            if (c == '\\') sb.Append(@"\\");
            else if (c == '"') sb.Append("\\\"");
            else if (c == '\r') sb.Append("\\r");
            else if (c == '\n') sb.Append("\\n");
            else if (c == '\t') sb.Append("\\t");
            else if (c < 32 || c > 126) sb.Append("\\u").Append(((int)c).ToString("x4"));
            else sb.Append(c);
        }
        return sb.ToString();
    }

    private static void Emit(string json)
    {
        Console.Out.WriteLine(json);
        Console.Out.Flush();
    }

    private static string PidArray(List<TrackedProc> tracked, string kind)
    {
        StringBuilder sb = new StringBuilder();
        sb.Append("[");
        bool first = true;
        foreach (TrackedProc item in tracked)
        {
            if (item.Kind != kind) continue;
            if (!first) sb.Append(",");
            first = false;
            sb.Append(item.Pid.ToString());
        }
        sb.Append("]");
        return sb.ToString();
    }

    private static string PathArray(List<TrackedProc> tracked, string kind)
    {
        StringBuilder sb = new StringBuilder();
        sb.Append("[");
        bool first = true;
        foreach (TrackedProc item in tracked)
        {
            if (item.Kind != kind) continue;
            if (!first) sb.Append(",");
            first = false;
            sb.Append("\"").Append(EscapeJson(item.Path)).Append("\"");
        }
        sb.Append("]");
        return sb.ToString();
    }

    private static void EmitSnapshot(bool open, List<TrackedProc> tracked)
    {
        string json =
            "{\"type\":\"snapshot\",\"source\":\"native-handle-scan\",\"open\":" + (open ? "true" : "false") +
            ",\"pids\":" + PidArray(tracked, "desktop") +
            ",\"paths\":" + PathArray(tracked, "desktop") +
            ",\"codexPids\":" + PidArray(tracked, "codex") + "}";
        Emit(json);
    }

    private static void EmitDesktopOpen(List<TrackedProc> tracked)
    {
        Emit("{\"type\":\"desktop-open\",\"source\":\"native-handle-scan\",\"pids\":" + PidArray(tracked, "desktop") + "}");
    }

    private static void EmitDesktopClosed()
    {
        Emit("{\"type\":\"desktop-closed\",\"source\":\"native-handle-scan\",\"pids\":[]}");
    }

    private static void EmitProcessStop(TrackedProc proc)
    {
        Emit("{\"type\":\"process-stop\",\"kind\":\"" + EscapeJson(proc.Kind) + "\",\"pid\":" + proc.Pid.ToString() + ",\"name\":\"" + EscapeJson(proc.Name) + "\"}");
    }

    private static bool MatchesDesktop(string name, string path, string rootNorm)
    {
        if (!string.Equals(name, "ChatGPT.exe", StringComparison.OrdinalIgnoreCase)) return false;
        string p = NormalizePath(path);
        if (p.Length == 0) return false;
        if (p.IndexOf("\\openai.codex_", StringComparison.Ordinal) < 0) return false;
        if (!p.EndsWith("\\app\\chatgpt.exe")) return false;
        if (rootNorm.Length > 0 && !IsInside(rootNorm, p)) return false;
        return true;
    }

    private static void CloseTracked(TrackedProc proc)
    {
        if (proc.Handle != IntPtr.Zero)
        {
            CloseHandle(proc.Handle);
            proc.Handle = IntPtr.Zero;
        }
    }

    private static bool Scan(List<TrackedProc> tracked, string rootNorm, bool trackCodex, HashSet<uint> knownPids)
    {
        Dictionary<uint, string> snapshot = SnapshotProcesses();
        bool changed = false;
        // Remove tracked entries that exited or whose PID was reused.
        for (int i = tracked.Count - 1; i >= 0; i--)
        {
            TrackedProc item = tracked[i];
            bool stillPresent = snapshot.ContainsKey(item.Pid);
            bool signaled = item.Handle != IntPtr.Zero && WaitForSingleObject(item.Handle, 0) == WAIT_OBJECT_0;
            if (!stillPresent || signaled)
            {
                tracked.RemoveAt(i);
                CloseTracked(item);
                EmitProcessStop(item);
                changed = true;
            }
        }
        // Rebuild known pids after removals.
        knownPids.Clear();
        foreach (TrackedProc item in tracked) knownPids.Add(item.Pid);
        foreach (KeyValuePair<uint, string> pair in snapshot)
        {
            uint pid = pair.Key;
            string name = pair.Value;
            if (knownPids.Contains(pid)) continue;
            string lower = name.ToLowerInvariant();
            bool wantsDesktop = lower == "chatgpt.exe";
            bool wantsCodex = trackCodex && lower == "codex.exe";
            if (!wantsDesktop && !wantsCodex) continue;
            IntPtr handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, false, pid);
            if (handle == IntPtr.Zero || handle == INVALID_HANDLE_VALUE) continue;
            string path = QueryProcessPath(handle);
            if (path.Length == 0)
            {
                CloseHandle(handle);
                continue;
            }
            string norm = NormalizePath(path);
            if (wantsDesktop)
            {
                if (!MatchesDesktop(name, path, rootNorm))
                {
                    CloseHandle(handle);
                    continue;
                }
                TrackedProc item = new TrackedProc();
                item.Pid = pid;
                item.Handle = handle;
                item.Path = path;
                item.Kind = "desktop";
                item.Name = name;
                tracked.Add(item);
                knownPids.Add(pid);
                changed = true;
            }
            else if (wantsCodex)
            {
                if (rootNorm.Length > 0 && !IsInside(rootNorm, norm))
                {
                    CloseHandle(handle);
                    continue;
                }
                TrackedProc item = new TrackedProc();
                item.Pid = pid;
                item.Handle = handle;
                item.Path = path;
                item.Kind = "codex";
                item.Name = name;
                tracked.Add(item);
                knownPids.Add(pid);
                changed = true;
            }
        }
        return changed;
    }

    public static void Run(int parentPid, int scanIntervalMs, string matchRoot, int snapshotIntervalMs, bool trackCodex)
    {
        if (scanIntervalMs < 25) scanIntervalMs = 25;
        if (snapshotIntervalMs < 1000) snapshotIntervalMs = 1000;
        string rootNorm = NormalizePath(matchRoot ?? "");
        List<TrackedProc> tracked = new List<TrackedProc>();
        HashSet<uint> knownPids = new HashSet<uint>();
        bool open = false;
        bool first = true;
        DateTime lastSnapshot = DateTime.MinValue;
        while (true)
        {
            if (!IsParentAlive(parentPid)) break;
            Scan(tracked, rootNorm, trackCodex, knownPids);
            bool nowOpen = false;
            foreach (TrackedProc item in tracked)
            {
                if (item.Kind == "desktop")
                {
                    nowOpen = true;
                    break;
                }
            }
            if (first)
            {
                EmitSnapshot(nowOpen, tracked);
                open = nowOpen;
                first = false;
                lastSnapshot = DateTime.UtcNow;
            }
            else if (nowOpen != open)
            {
                open = nowOpen;
                if (open) EmitDesktopOpen(tracked);
                else EmitDesktopClosed();
                lastSnapshot = DateTime.UtcNow;
            }
            if ((DateTime.UtcNow - lastSnapshot).TotalMilliseconds >= snapshotIntervalMs)
            {
                EmitSnapshot(open, tracked);
                lastSnapshot = DateTime.UtcNow;
            }
            if (tracked.Count > 0)
            {
                int count = Math.Min(tracked.Count, 63);
                IntPtr[] handles = new IntPtr[count];
                for (int i = 0; i < count; i++) handles[i] = tracked[i].Handle;
                uint wait = WaitForMultipleObjects((uint)count, handles, false, (uint)scanIntervalMs);
                if (wait >= WAIT_OBJECT_0 && wait < WAIT_OBJECT_0 + (uint)count)
                {
                    int index = (int)(wait - WAIT_OBJECT_0);
                    if (index >= 0 && index < tracked.Count)
                    {
                        TrackedProc item = tracked[index];
                        tracked.RemoveAt(index);
                        CloseTracked(item);
                        EmitProcessStop(item);
                    }
                    continue;
                }
            }
            else
            {
                System.Threading.Thread.Sleep(Math.Max(50, scanIntervalMs));
            }
        }
    }
}
'@

Add-Type -TypeDefinition $source -Language CSharp
[AgentBridgeWatcher]::Run($ParentPid, $ScanIntervalMs, $MatchRoot, $SnapshotIntervalMs, ($TrackCodex -ne 0))
