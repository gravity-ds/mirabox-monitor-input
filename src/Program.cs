/*
 * ddc-helper — Windows DDC/CI helper for the StreamDock "Monitor Input" plugin.
 *
 * Commands:
 *   ddc-helper.exe list
 *   ddc-helper.exe get [<monitorId>|auto]
 *   ddc-helper.exe set <monitorId|auto> <value>
 *
 * Output: a single JSON object on stdout. Exit code 0 on success, 1 on error.
 *
 * Uses the Windows Monitor Configuration API (dxva2.dll) through physical monitor
 * handles, so it works without elevation. Monitor identity is read from EDID in the
 * registry and is stable across DISPLAY1/DISPLAY2 renumbering.
 */
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading;
using Microsoft.Win32;

namespace DdcHelper
{
    internal static class Native
    {
        public const int MONITORINFOF_PRIMARY = 0x00000001;

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct PHYSICAL_MONITOR
        {
            public IntPtr hPhysicalMonitor;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
            public string szPhysicalMonitorDescription;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct RECT { public int left, top, right, bottom; }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct MONITORINFOEX
        {
            public int cbSize;
            public RECT rcMonitor;
            public RECT rcWork;
            public uint dwFlags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
            public string szDevice;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct DISPLAY_DEVICE
        {
            public int cb;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
            public string DeviceName;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
            public string DeviceString;
            public int StateFlags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
            public string DeviceID;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
            public string DeviceKey;
        }

        public delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdcMonitor, ref RECT lprcMonitor, IntPtr dwData);

        [StructLayout(LayoutKind.Sequential)]
        public struct LUID { public uint LowPart; public int HighPart; }

        [StructLayout(LayoutKind.Sequential)]
        public struct DISPLAYCONFIG_PATH_SOURCE_INFO
        {
            public LUID adapterId;
            public uint id;
            public uint modeInfoIdx;
            public uint statusFlags;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct DISPLAYCONFIG_RATIONAL { public uint Numerator; public uint Denominator; }

        [StructLayout(LayoutKind.Sequential)]
        public struct DISPLAYCONFIG_PATH_TARGET_INFO
        {
            public LUID adapterId;
            public uint id;
            public uint modeInfoIdx;
            public uint outputTechnology;
            public uint rotation;
            public uint scaling;
            public DISPLAYCONFIG_RATIONAL refreshRate;
            public uint scanLineOrdering;
            public int targetAvailable;
            public uint statusFlags;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct DISPLAYCONFIG_PATH_INFO
        {
            public DISPLAYCONFIG_PATH_SOURCE_INFO sourceInfo;
            public DISPLAYCONFIG_PATH_TARGET_INFO targetInfo;
            // Native DISPLAYCONFIG_PATH_INFO is 72 bytes: 20 + 48 + UINT32 flags.
            public uint flags;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct DISPLAYCONFIG_DEVICE_INFO_HEADER
        {
            public uint type;
            public uint size;
            public LUID adapterId;
            public uint id;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct DISPLAYCONFIG_SOURCE_DEVICE_NAME
        {
            public DISPLAYCONFIG_DEVICE_INFO_HEADER header;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
            public string viewGdiDeviceName;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct DISPLAYCONFIG_TARGET_DEVICE_NAME
        {
            public DISPLAYCONFIG_DEVICE_INFO_HEADER header;
            public uint flags;
            public uint outputTechnology;
            public ushort edidManufactureId;
            public ushort edidProductCodeId;
            public uint connectorInstance;
            // Native order/sizes: friendly name [64], then device path [128] (total size 420).
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)]
            public string friendlyName;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
            public string monitorDevicePath;
        }

        [DllImport("user32.dll")]
        public static extern int GetDisplayConfigBufferSizes(uint flags, out uint numPathArrayElements, out uint numModeInfoArrayElements);
        [DllImport("user32.dll")]
        public static extern int QueryDisplayConfig(uint flags, ref uint numPathArrayElements, [Out] DISPLAYCONFIG_PATH_INFO[] pathInfoArray, ref uint numModeInfoArrayElements, IntPtr modeInfoArray, IntPtr currentTopologyId);
        [DllImport("user32.dll")]
        public static extern int DisplayConfigGetDeviceInfo(ref DISPLAYCONFIG_TARGET_DEVICE_NAME deviceName);
        [DllImport("user32.dll")]
        public static extern int DisplayConfigGetDeviceInfo(ref DISPLAYCONFIG_SOURCE_DEVICE_NAME deviceName);

        [DllImport("user32.dll")]
        public static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr lprcClip, MonitorEnumProc lpfnEnum, IntPtr dwData);
        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFOEX lpmi);
        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool EnumDisplayDevices(string lpDevice, uint iDevNum, ref DISPLAY_DEVICE lpDisplayDevice, uint dwFlags);

        [DllImport("dxva2.dll", SetLastError = true)]
        public static extern bool GetNumberOfPhysicalMonitorsFromHMONITOR(IntPtr hMonitor, out uint pdwNumberOfPhysicalMonitors);
        [DllImport("dxva2.dll", SetLastError = true)]
        public static extern bool GetPhysicalMonitorsFromHMONITOR(IntPtr hMonitor, uint dwPhysicalMonitorArraySize, [Out] PHYSICAL_MONITOR[] pPhysicalMonitorArray);
        [DllImport("dxva2.dll", SetLastError = true)]
        public static extern bool DestroyPhysicalMonitors(uint dwPhysicalMonitorArraySize, [In] PHYSICAL_MONITOR[] pPhysicalMonitorArray);
        [DllImport("dxva2.dll", SetLastError = true)]
        public static extern bool GetCapabilitiesStringLength(IntPtr hMonitor, out uint pdwCapabilitiesStringLengthInCharacters);
        [DllImport("dxva2.dll", SetLastError = true)]
        public static extern bool CapabilitiesRequestAndCapabilitiesReply(IntPtr hMonitor, [Out] StringBuilder pszASCIICapabilitiesString, uint dwCapabilitiesStringLengthInCharacters);
        [DllImport("dxva2.dll", SetLastError = true)]
        public static extern bool GetVCPFeatureAndVCPFeatureReply(IntPtr hMonitor, byte bVCPCode, out uint pvct, out uint pdwCurrentValue, out uint pdwMaximumValue);
        [DllImport("dxva2.dll", SetLastError = true)]
        public static extern bool SetVCPFeature(IntPtr hMonitor, byte bVCPCode, uint dwNewValue);
    }

    internal sealed class RawMonitor : IDisposable
    {
        public string Device;
        public string Id;
        public string Name;
        public string Manufacturer;
        public string Model;
        public string Serial;
        public int Width;
        public int Height;
        public bool Primary;
        public int DisplayIndex;

        public Native.PHYSICAL_MONITOR[] Pms;
        public uint PmCount;

        // Filled by Probe()
        public bool DdcOk;
        public uint? CurrentInput;
        public uint? MaxInput;
        public uint[] SupportedInputs = Array.Empty<uint>();
        public string Error;

        public IntPtr Handle
        {
            get { return (Pms != null && Pms.Length > 0) ? Pms[0].hPhysicalMonitor : IntPtr.Zero; }
        }

        public void Dispose()
        {
            if (Pms != null)
            {
                try { Native.DestroyPhysicalMonitors(PmCount, Pms); } catch { }
                Pms = null;
                PmCount = 0;
            }
        }
    }

    internal static class Program
    {
        private static readonly Regex Vcp60Regex =
            new Regex(@"(?<![0-9A-Fa-f])60\s*\(\s*([^)]*)\)", RegexOptions.Compiled);

        private static string Hex(int err)
        {
            return "0x" + unchecked((uint)err).ToString("X8", CultureInfo.InvariantCulture);
        }

        private static string Hex4(uint v)
        {
            return "0x" + v.ToString("X2", CultureInfo.InvariantCulture);
        }

        private static string Ascii(byte[] b, int off, int len)
        {
            var sb = new StringBuilder();
            for (int i = 0; i < len && off + i < b.Length; i++)
            {
                byte c = b[off + i];
                if (c == 0) break;
                if (c >= 0x20 && c < 0x7F) sb.Append((char)c);
            }
            return sb.ToString().Trim();
        }

        private sealed class EdidInfo
        {
            public string Manufacturer = "";
            public string Name = "";
            public string Serial = "";
            public string Pnp = "";
        }

        private static Dictionary<string, EdidInfo> BuildEdidMap()
        {
            var map = new Dictionary<string, EdidInfo>(StringComparer.OrdinalIgnoreCase);
            try
            {
                uint numPaths = 0, numModes = 0;
                if (Native.GetDisplayConfigBufferSizes(2, out numPaths, out numModes) != 0 || numPaths == 0)
                    return map;

                var paths = new Native.DISPLAYCONFIG_PATH_INFO[numPaths];
                IntPtr modes = Marshal.AllocHGlobal((int)numModes * 64);
                try
                {
                    if (Native.QueryDisplayConfig(2, ref numPaths, paths, ref numModes, modes, IntPtr.Zero) != 0)
                        return map;
                }
                finally
                {
                    Marshal.FreeHGlobal(modes);
                }

                for (int i = 0; i < numPaths; i++)
                {
                    var src = new Native.DISPLAYCONFIG_SOURCE_DEVICE_NAME();
                    src.header.type = 1; // DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME
                    src.header.size = (uint)Marshal.SizeOf<Native.DISPLAYCONFIG_SOURCE_DEVICE_NAME>();
                    src.header.adapterId = paths[i].sourceInfo.adapterId;
                    src.header.id = paths[i].sourceInfo.id;
                    if (Native.DisplayConfigGetDeviceInfo(ref src) != 0) continue;

                    var tgt = new Native.DISPLAYCONFIG_TARGET_DEVICE_NAME();
                    tgt.header.type = 2; // DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME
                    tgt.header.size = (uint)Marshal.SizeOf<Native.DISPLAYCONFIG_TARGET_DEVICE_NAME>();
                    tgt.header.adapterId = paths[i].targetInfo.adapterId;
                    tgt.header.id = paths[i].targetInfo.id;
                    if (Native.DisplayConfigGetDeviceInfo(ref tgt) != 0) continue;

                    string gdi = src.viewGdiDeviceName ?? "";
                    string mpath = tgt.monitorDevicePath ?? "";
                    if (gdi.Length == 0 || mpath.Length == 0) continue;

                    var info = ReadEdidFromDevicePath(mpath);
                    if (info.Name.Length == 0 && !string.IsNullOrEmpty(tgt.friendlyName) && tgt.friendlyName != "Generic PnP Monitor")
                        info.Name = tgt.friendlyName.Trim();
                    map[gdi] = info;
                }
            }
            catch { }
            return map;
        }

        private static EdidInfo ReadEdidFromDevicePath(string monitorDevicePath)
        {
            // \\?\DISPLAY#TCL3405#5&3226be83&0&UID4356#{guid}
            var info = new EdidInfo();
            string p = monitorDevicePath;
            if (p.StartsWith(@"\\?\", StringComparison.Ordinal)) p = p.Substring(4);
            int hash = p.IndexOf('{');
            if (hash >= 0) p = p.Substring(0, hash);
            p = p.TrimEnd('#').Replace('#', '\\');
            // p: DISPLAY\TCL3405\5&3226be83&0&UID4356
            var parts = p.Split('\\');
            if (parts.Length >= 2) info.Pnp = parts[1];

            byte[] edid = null;
            try
            {
                string regPath = @"SYSTEM\CurrentControlSet\Enum\" + p + @"\Device Parameters";
                using (var key = Registry.LocalMachine.OpenSubKey(regPath, false))
                {
                    if (key != null) edid = key.GetValue("EDID") as byte[];
                }
            }
            catch { }

            if (edid != null && edid.Length >= 128)
            {
                int m = (edid[8] << 8) | edid[9];
                var sb = new StringBuilder();
                sb.Append((char)(((m >> 10) & 0x1F) + 'A' - 1));
                sb.Append((char)(((m >> 5) & 0x1F) + 'A' - 1));
                sb.Append((char)((m & 0x1F) + 'A' - 1));
                string man = sb.ToString().Trim('@', 'A', ' ');
                if (man.Length > 0) info.Manufacturer = man;

                for (int i = 0; i < 4; i++)
                {
                    int off = 54 + i * 18;
                    if (off + 18 > edid.Length) break;
                    if (edid[off] != 0 || edid[off + 1] != 0 || edid[off + 3] == 0) continue;
                    if (edid[off + 3] == 0xFC && info.Name.Length == 0)
                        info.Name = Ascii(edid, off + 5, 13);
                    else if (edid[off + 3] == 0xFF && info.Serial.Length == 0)
                        info.Serial = Ascii(edid, off + 5, 13);
                }
                if (info.Serial.Length == 0)
                {
                    uint num = (uint)(edid[12] | (edid[13] << 8) | (edid[14] << 16) | (edid[15] << 24));
                    if (num != 0) info.Serial = num.ToString(CultureInfo.InvariantCulture);
                }
            }
            if (info.Serial.Length == 0 && parts.Length >= 3) info.Serial = parts[2];
            return info;
        }

        private static List<RawMonitor> EnumerateRaw()
        {
            var list = new List<RawMonitor>();
            var edidMap = BuildEdidMap();
            int displayIndex = 0;

            Native.EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, delegate(IntPtr hMon, IntPtr hdc, ref Native.RECT r, IntPtr data)
            {
                displayIndex++;
                var mi = new Native.MONITORINFOEX();
                mi.cbSize = Marshal.SizeOf<Native.MONITORINFOEX>();
                bool gotInfo = Native.GetMonitorInfo(hMon, ref mi);
                string dev = gotInfo ? mi.szDevice : "?";

                EdidInfo edid;
                if (!edidMap.TryGetValue(dev, out edid)) edid = new EdidInfo();
                if (edid.Serial.Length == 0) edid.Serial = "noid";

                uint count = 0;
                if (!Native.GetNumberOfPhysicalMonitorsFromHMONITOR(hMon, out count) || count == 0)
                    return true;
                var pms = new Native.PHYSICAL_MONITOR[count];
                if (!Native.GetPhysicalMonitorsFromHMONITOR(hMon, count, pms))
                    return true;

                string serialKey = string.IsNullOrEmpty(edid.Serial) ? "noid" : edid.Serial;
                string id = "edid:" + (string.IsNullOrEmpty(edid.Pnp) ? "UNKNOWN" : edid.Pnp) + ":" + serialKey;

                var m = new RawMonitor();
                m.Device = dev;
                m.Id = id;
                m.Name = edid.Name;
                m.Manufacturer = edid.Manufacturer;
                m.Serial = edid.Serial;
                m.Model = edid.Name;
                m.DisplayIndex = displayIndex;
                m.Width = gotInfo ? (mi.rcMonitor.right - mi.rcMonitor.left) : 0;
                m.Height = gotInfo ? (mi.rcMonitor.bottom - mi.rcMonitor.top) : 0;
                m.Primary = gotInfo && ((mi.dwFlags & Native.MONITORINFOF_PRIMARY) != 0);
                m.Pms = pms;
                m.PmCount = count;
                if (string.IsNullOrEmpty(m.Name))
                    m.Name = string.IsNullOrEmpty(edid.Manufacturer) ? "Monitor" : (edid.Manufacturer + " Monitor");
                list.Add(m);
                return true;
            }, IntPtr.Zero);

            return list;
        }

        private static uint[] ParseSupportedInputs(string caps)
        {
            var vals = new List<uint>();
            if (string.IsNullOrEmpty(caps)) return vals.ToArray();
            var m = Vcp60Regex.Match(caps);
            if (!m.Success) return vals.ToArray();
            foreach (var token in Regex.Split(m.Groups[1].Value.Trim(), @"\s+"))
            {
                uint v;
                if (token.Length > 0 && uint.TryParse(token, NumberStyles.HexNumber, CultureInfo.InvariantCulture, out v))
                    vals.Add(v);
            }
            return vals.ToArray();
        }

        private static void Probe(RawMonitor m)
        {
            var h = m.Handle;
            if (h == IntPtr.Zero)
            {
                m.DdcOk = false;
                m.Error = "DDC_UNAVAILABLE";
                return;
            }

            bool capsOk = false;
            uint len = 0;
            string caps = null;
            for (int attempt = 0; attempt < 2 && !capsOk; attempt++)
            {
                if (Native.GetCapabilitiesStringLength(h, out len) && len > 0)
                {
                    var csb = new StringBuilder((int)len + 1);
                    if (Native.CapabilitiesRequestAndCapabilitiesReply(h, csb, len))
                    {
                        caps = csb.ToString();
                        capsOk = true;
                    }
                    else
                    {
                        m.Error = Hex(Marshal.GetLastWin32Error());
                    }
                }
                else
                {
                    m.Error = Hex(Marshal.GetLastWin32Error());
                }
                if (!capsOk) Thread.Sleep(250);
            }

            if (capsOk)
            {
                m.SupportedInputs = ParseSupportedInputs(caps);
                // This monitor family needs a pause between DDC requests; without it
                // replies for the next request can be shifted/garbled.
                for (int attempt = 0; attempt < 2 && !m.CurrentInput.HasValue; attempt++)
                {
                    Thread.Sleep(attempt == 0 ? 250 : 350);
                    uint vct, cur, max;
                    if (Native.GetVCPFeatureAndVCPFeatureReply(h, 0x60, out vct, out cur, out max))
                    {
                        m.CurrentInput = cur;
                        m.MaxInput = max;
                        m.DdcOk = true;
                        m.Error = null;
                    }
                    else
                    {
                        m.Error = Hex(Marshal.GetLastWin32Error());
                    }
                }
            }
            m.DdcOk = m.CurrentInput.HasValue;
        }

        private static RawMonitor FindTarget(List<RawMonitor> monitors, string id, out bool found)
        {
            found = false;
            if (string.IsNullOrEmpty(id) || id.Equals("auto", StringComparison.OrdinalIgnoreCase))
            {
                // Prefer a monitor whose DDC/CI checks out; fall back to the first one.
                foreach (var m in monitors)
                {
                    try
                    {
                        Probe(m);
                        if (m.DdcOk) { found = true; return m; }
                    }
                    catch { }
                }
                foreach (var m in monitors)
                {
                    if (m.SupportedInputs.Length > 0) { found = true; return m; }
                }
                if (monitors.Count > 0) { found = true; return monitors[0]; }
                return null;
            }

            foreach (var m in monitors)
            {
                if (string.Equals(m.Id, id, StringComparison.OrdinalIgnoreCase))
                {
                    found = true;
                    return m;
                }
            }
            // Also match a short form (e.g. "TCL3405:serial") or device name.
            foreach (var m in monitors)
            {
                if (m.Device.Equals(id, StringComparison.OrdinalIgnoreCase) ||
                    m.Name.Equals(id, StringComparison.OrdinalIgnoreCase))
                {
                    found = true;
                    return m;
                }
            }
            return null;
        }

        private static bool ParseValue(string s, out uint value)
        {
            value = 0;
            if (string.IsNullOrEmpty(s)) return false;
            s = s.Trim();
            if (s.StartsWith("0x", StringComparison.OrdinalIgnoreCase))
                return uint.TryParse(s.Substring(2), NumberStyles.HexNumber, CultureInfo.InvariantCulture, out value);
            return uint.TryParse(s, NumberStyles.Integer, CultureInfo.InvariantCulture, out value);
        }

        private static string WriteJson(Action<Utf8JsonWriter> body)
        {
            using (var ms = new MemoryStream())
            {
                using (var w = new Utf8JsonWriter(ms))
                {
                    w.WriteStartObject();
                    body(w);
                    w.WriteEndObject();
                }
                return Encoding.UTF8.GetString(ms.ToArray());
            }
        }

        private static void WriteMonitor(Utf8JsonWriter w, RawMonitor m)
        {
            w.WriteStartObject();
            w.WriteString("id", m.Id ?? "");
            w.WriteString("device", m.Device ?? "");
            w.WriteString("name", m.Name ?? "");
            w.WriteString("manufacturer", m.Manufacturer ?? "");
            w.WriteString("model", m.Model ?? "");
            w.WriteString("serial", m.Serial ?? "");
            w.WriteNumber("width", m.Width);
            w.WriteNumber("height", m.Height);
            w.WriteBoolean("primary", m.Primary);
            w.WriteNumber("displayIndex", m.DisplayIndex);
            w.WriteBoolean("ddcOk", m.DdcOk);
            if (m.CurrentInput.HasValue) w.WriteNumber("currentInput", m.CurrentInput.Value);
            else w.WriteNull("currentInput");
            if (m.MaxInput.HasValue) w.WriteNumber("maxInput", m.MaxInput.Value);
            else w.WriteNull("maxInput");
            w.WriteStartArray("supportedInputs");
            foreach (var v in m.SupportedInputs) w.WriteNumberValue(v);
            w.WriteEndArray();
            if (string.IsNullOrEmpty(m.Error)) w.WriteNull("error");
            else w.WriteString("error", m.Error);
            w.WriteEndObject();
        }

        private static string ToString(uint? v)
        {
            return v.HasValue ? v.Value.ToString(CultureInfo.InvariantCulture) : "null";
        }

        private static int Main(string[] args)
        {
            Console.OutputEncoding = new UTF8Encoding(false);
            string cmd = (args.Length > 0 ? args[0] : "list").ToLowerInvariant();
            var monitors = new List<RawMonitor>();
            try
            {
                monitors = EnumerateRaw();

                if (cmd == "list")
                {
                    foreach (var m in monitors) Probe(m);
                    string json = WriteJson(w =>
                    {
                        w.WriteBoolean("ok", true);
                        w.WriteStartArray("monitors");
                        foreach (var m in monitors) WriteMonitor(w, m);
                        w.WriteEndArray();
                    });
                    Console.WriteLine(json);
                    return 0;
                }

                if (cmd == "get")
                {
                    string id = args.Length > 1 ? args[1] : "auto";
                    bool found;
                    var m = FindTarget(monitors, id, out found);
                    if (m == null)
                    {
                        Console.WriteLine(WriteJson(w =>
                        {
                            w.WriteBoolean("ok", false);
                            w.WriteString("error", found ? "NO_MONITOR" : "MONITOR_NOT_FOUND");
                        }));
                        return 1;
                    }
                    if (m.CurrentInput == null && !m.DdcOk) Probe(m);
                    bool ok = m.CurrentInput.HasValue;
                    string json = WriteJson(w =>
                    {
                        w.WriteBoolean("ok", ok);
                        if (!ok) w.WriteString("error", m.Error ?? "DDC_READ_FAILED");
                        w.WriteNumber("value", m.CurrentInput ?? 0);
                        w.WriteString("id", m.Id ?? "");
                        w.WriteString("name", m.Name ?? "");
                    });
                    Console.WriteLine(json);
                    return ok ? 0 : 1;
                }

                if (cmd == "set")
                {
                    if (args.Length < 3)
                    {
                        Console.WriteLine("{\"ok\":false,\"error\":\"USAGE: ddc-helper set <monitorId|auto> <value>\"}");
                        return 1;
                    }
                    string id = args[1];
                    uint value;
                    if (!ParseValue(args[2], out value) || value > 255)
                    {
                        Console.WriteLine("{\"ok\":false,\"error\":\"INVALID_VALUE\"}");
                        return 1;
                    }

                    // For an explicit id, do not probe first: the monitor may be on another
                    // input where reads fail but writes over this link still work.
                    RawMonitor target = null;
                    if (!string.IsNullOrEmpty(id) && !id.Equals("auto", StringComparison.OrdinalIgnoreCase))
                    {
                        bool found;
                        target = FindTarget(monitors, id, out found);
                    }

                    bool ok = false;
                    int lastErr = 0;
                    string usedId = id;
                    if (target != null)
                    {
                        ok = Native.SetVCPFeature(target.Handle, 0x60, value);
                        if (!ok) lastErr = Marshal.GetLastWin32Error();
                        usedId = target.Id;
                    }
                    else if (string.IsNullOrEmpty(id) || id.Equals("auto", StringComparison.OrdinalIgnoreCase))
                    {
                        foreach (var m in monitors)
                        {
                            if (m.Handle == IntPtr.Zero) continue;
                            if (Native.SetVCPFeature(m.Handle, 0x60, value))
                            {
                                ok = true;
                                target = m;
                                usedId = m.Id;
                                break;
                            }
                            lastErr = Marshal.GetLastWin32Error();
                        }
                    }

                    if (!ok)
                    {
                        string err = target == null ? "MONITOR_NOT_FOUND" : Hex(lastErr);
                        Console.WriteLine(WriteJson(w =>
                        {
                            w.WriteBoolean("ok", false);
                            w.WriteString("error", err);
                            w.WriteString("id", usedId ?? "");
                        }));
                        return 1;
                    }

                    string json = WriteJson(w =>
                    {
                        w.WriteBoolean("ok", true);
                        w.WriteNumber("value", value);
                        w.WriteString("id", target.Id ?? "");
                        w.WriteString("name", target.Name ?? "");
                        w.WriteString("device", target.Device ?? "");
                    });
                    Console.WriteLine(json);
                    return 0;
                }

                Console.WriteLine("{\"ok\":false,\"error\":\"UNKNOWN_COMMAND\"}");
                return 1;
            }
            catch (Exception ex)
            {
                string msg = ex.GetType().Name + ": " + ex.Message;
                Console.WriteLine(WriteJson(w =>
                {
                    w.WriteBoolean("ok", false);
                    w.WriteString("error", msg);
                }));
                return 1;
            }
            finally
            {
                foreach (var m in monitors) m.Dispose();
            }
        }
    }
}
