using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class Program
{
    public static int Main(string[] args)
    {
        Console.OutputEncoding = new UTF8Encoding(false);

        try
        {
            string filterBase64 = GetArg(args, "--filter-base64");
            string portText = GetArg(args, "--transparent-port");
            if (String.IsNullOrWhiteSpace(filterBase64) || String.IsNullOrWhiteSpace(portText))
            {
                throw new ArgumentException("WINDIVERT_HELPER_ARGS_INVALID");
            }

            int transparentPort;
            if (!Int32.TryParse(portText, out transparentPort) || transparentPort <= 0 || transparentPort > 65535)
            {
                throw new ArgumentException("WINDIVERT_HELPER_PORT_INVALID");
            }

            string filter = Encoding.UTF8.GetString(Convert.FromBase64String(filterBase64));
            TransparentRedirector.Run(filter, transparentPort);
            return 0;
        }
        catch (Exception ex)
        {
            Exception err = ex;
            while (err.InnerException != null) err = err.InnerException;
            FriendlyError friendly = FriendlyError.FromException(err);
            WriteJsonLine(
                "{\"type\":\"error\",\"name\":\"WinDivert\",\"message\":\"" +
                Escape(friendly.Message) +
                "\",\"code\":" +
                (friendly.Code.HasValue ? friendly.Code.Value.ToString() : "null") +
                "}"
            );
            return 1;
        }
    }

    private static string GetArg(string[] args, string name)
    {
        for (int i = 0; i < args.Length - 1; i++)
        {
            if (String.Equals(args[i], name, StringComparison.OrdinalIgnoreCase))
            {
                return args[i + 1];
            }
        }
        return null;
    }

    private static void WriteJsonLine(string line)
    {
        Console.Out.WriteLine(line);
        Console.Out.Flush();
    }

    private static string Escape(string value)
    {
        return (value ?? "").Replace("\\", "\\\\").Replace("\"", "\\\"");
    }

    private sealed class FriendlyError
    {
        public string Message;
        public int? Code;

        public static FriendlyError FromException(Exception error)
        {
            string message = error.Message;
            int? code = null;
            Win32Exception win32 = error as Win32Exception;
            if (win32 != null)
            {
                code = win32.NativeErrorCode;
                switch (code.Value)
                {
                    case 2: message = "WINDIVERT_FILES_MISSING"; break;
                    case 5: message = "WINDIVERT_NEEDS_ADMIN"; break;
                    case 87: message = "WINDIVERT_FILTER_INVALID"; break;
                    case 577: message = "WINDIVERT_DRIVER_SIGNATURE_BLOCKED"; break;
                    case 654: message = "WINDIVERT_DRIVER_VERSION_CONFLICT"; break;
                    case 1275: message = "WINDIVERT_DRIVER_BLOCKED"; break;
                    case 1753: message = "WINDIVERT_BFE_DISABLED"; break;
                }
            }
            else if (error is DllNotFoundException)
            {
                message = "WINDIVERT_DLL_NOT_FOUND";
            }
            else if (error is BadImageFormatException)
            {
                message = "WINDIVERT_DLL_ARCH_MISMATCH";
            }

            return new FriendlyError { Message = message, Code = code };
        }
    }
}

public static class TransparentRedirector
{
    private const int LayerNetwork = 0;
    private const int ParamQueueLength = 0;
    private const int ParamQueueTime = 1;
    private const int ParamQueueSize = 2;
    private const int MaxPacket = 0xFFFF;
    private const int AddrSize = 80;
    private const uint Loopback = 0x7F000001;
    private const int FlowTtlMinutes = 30;
    private static readonly object FlowLock = new object();
    private static readonly Dictionary<string, Flow> ProxyFlows = new Dictionary<string, Flow>();
    private static readonly Dictionary<string, Flow> OriginalFlows = new Dictionary<string, Flow>();
    private static readonly Dictionary<string, BypassTarget> BypassTargets = new Dictionary<string, BypassTarget>();
    private static readonly Dictionary<string, DateTime> BypassFlows = new Dictionary<string, DateTime>();
    private static long PacketCount = 0;

    [DllImport("WinDivert.dll", CallingConvention = CallingConvention.Cdecl, SetLastError = true, CharSet = CharSet.Ansi)]
    private static extern IntPtr WinDivertOpen(string filter, int layer, short priority, ulong flags);

    [DllImport("WinDivert.dll", CallingConvention = CallingConvention.Cdecl, SetLastError = true)]
    private static extern bool WinDivertRecv(IntPtr handle, byte[] packet, uint packetLen, out uint recvLen, byte[] addr);

    [DllImport("WinDivert.dll", CallingConvention = CallingConvention.Cdecl, SetLastError = true)]
    private static extern bool WinDivertSend(IntPtr handle, byte[] packet, uint packetLen, out uint sendLen, byte[] addr);

    [DllImport("WinDivert.dll", CallingConvention = CallingConvention.Cdecl, SetLastError = true)]
    private static extern bool WinDivertClose(IntPtr handle);

    [DllImport("WinDivert.dll", CallingConvention = CallingConvention.Cdecl, SetLastError = true)]
    private static extern bool WinDivertSetParam(IntPtr handle, int param, ulong value);

    [DllImport("WinDivert.dll", CallingConvention = CallingConvention.Cdecl, SetLastError = true)]
    private static extern bool WinDivertHelperCalcChecksums(byte[] packet, uint packetLen, byte[] addr, ulong flags);

    public static void Run(string filter, int transparentPort)
    {
        IntPtr handle = WinDivertOpen(filter, LayerNetwork, 0, 0);
        if (handle == new IntPtr(-1))
        {
            throw new Win32Exception(Marshal.GetLastWin32Error());
        }

        WinDivertSetParam(handle, ParamQueueLength, 8192);
        WinDivertSetParam(handle, ParamQueueSize, 16777216);
        WinDivertSetParam(handle, ParamQueueTime, 4096);

        StartCommandReader();

        Console.Out.WriteLine("{\"type\":\"ready\",\"filter\":\"" + Escape(filter) + "\"}");
        Console.Out.Flush();

        byte[] packet = new byte[MaxPacket];
        byte[] addr = new byte[AddrSize];
        try
        {
            while (true)
            {
                uint recvLen;
                if (!WinDivertRecv(handle, packet, (uint)packet.Length, out recvLen, addr))
                {
                    continue;
                }

                byte[] copy = new byte[recvLen];
                Buffer.BlockCopy(packet, 0, copy, 0, (int)recvLen);
                bool modified = ProcessPacket(copy, recvLen, addr, (ushort)transparentPort);
                if (modified)
                {
                    ZeroChecksums(copy);
                    WinDivertHelperCalcChecksums(copy, recvLen, addr, 0);
                }

                uint sendLen;
                WinDivertSend(handle, copy, recvLen, out sendLen, addr);

                PacketCount++;
                if ((PacketCount & 0x0FFF) == 0)
                {
                    Cleanup();
                }
            }
        }
        finally
        {
            WinDivertClose(handle);
        }
    }

    private static bool ProcessPacket(byte[] packet, uint length, byte[] addr, ushort transparentPort)
    {
        if (length < 40) return false;
        int version = (packet[0] >> 4) & 0x0F;
        if (version != 4) return false;
        int ipHeaderLength = (packet[0] & 0x0F) * 4;
        if (ipHeaderLength < 20 || length < ipHeaderLength + 20) return false;
        if (packet[9] != 6) return false;

        int tcp = ipHeaderLength;
        uint srcAddr = ReadUInt32(packet, 12);
        uint dstAddr = ReadUInt32(packet, 16);
        ushort srcPort = ReadUInt16(packet, tcp);
        ushort dstPort = ReadUInt16(packet, tcp + 2);
        byte flags = packet[tcp + 13];
        bool syn = (flags & 0x02) != 0;
        bool ack = (flags & 0x10) != 0;
        bool finOrRst = (flags & 0x05) != 0;
        bool outbound = IsOutbound(addr);

        if (outbound && srcPort == transparentPort)
        {
            string clientKey = ProxyKey(srcAddr, dstAddr, dstPort);
            Flow flow;
            if (!ProxyFlows.TryGetValue(clientKey, out flow)) return false;
            flow.LastSeen = DateTime.UtcNow;
            WriteUInt32(packet, 12, flow.TargetAddr);
            WriteUInt16(packet, tcp, flow.TargetPort);
            WriteUInt32(packet, 16, flow.ClientAddr);
            WriteUInt16(packet, tcp + 2, flow.ClientPort);
            SetOutbound(addr, false);
            SetLoopback(addr, false);
            if ((flags & 0x04) != 0) RemoveFlow(flow);
            return true;
        }

        if (!outbound || dstAddr == Loopback || dstPort == transparentPort)
        {
            return false;
        }

        if (IsBypassFlow(srcAddr, srcPort, dstAddr, dstPort, finOrRst))
        {
            return false;
        }

        if (syn && !ack && TryConsumeBypassTarget(dstAddr, dstPort))
        {
            AddBypassFlow(srcAddr, srcPort, dstAddr, dstPort);
            return false;
        }

        string originalKey = OriginalKey(srcAddr, srcPort, dstAddr, dstPort);
        Flow existing;
        if (!OriginalFlows.TryGetValue(originalKey, out existing))
        {
            existing = new Flow
            {
                ClientAddr = srcAddr,
                ClientPort = srcPort,
                TargetAddr = dstAddr,
                TargetPort = dstPort,
                LastSeen = DateTime.UtcNow
            };
            OriginalFlows[originalKey] = existing;
            ProxyFlows[ProxyKey(srcAddr, dstAddr, srcPort)] = existing;
        }
        else
        {
            existing.LastSeen = DateTime.UtcNow;
        }

        if (syn && !ack)
        {
            EmitMapping(existing);
        }

        WriteUInt32(packet, 12, dstAddr);
        WriteUInt16(packet, tcp, srcPort);
        WriteUInt32(packet, 16, srcAddr);
        WriteUInt16(packet, tcp + 2, transparentPort);
        SetOutbound(addr, false);
        SetLoopback(addr, false);
        return true;
    }

    private static void EmitMapping(Flow flow)
    {
        Console.Out.WriteLine(
            "{\"type\":\"mapping\",\"clientHost\":\"" + ToIp(flow.ClientAddr) +
            "\",\"clientPort\":" + flow.ClientPort +
            ",\"targetHost\":\"" + ToIp(flow.TargetAddr) +
            "\",\"targetPort\":" + flow.TargetPort + "}"
        );
        Console.Out.Flush();
    }

    private static void RemoveFlow(Flow flow)
    {
        OriginalFlows.Remove(OriginalKey(flow.ClientAddr, flow.ClientPort, flow.TargetAddr, flow.TargetPort));
        ProxyFlows.Remove(ProxyKey(flow.ClientAddr, flow.TargetAddr, flow.ClientPort));
    }

    private static void Cleanup()
    {
        DateTime limit = DateTime.UtcNow.AddMinutes(-FlowTtlMinutes);
        List<Flow> expired = new List<Flow>();
        foreach (Flow flow in OriginalFlows.Values)
        {
            if (flow.LastSeen < limit) expired.Add(flow);
        }
        foreach (Flow flow in expired) RemoveFlow(flow);
        CleanupBypass(limit);
    }

    private static void StartCommandReader()
    {
        Thread thread = new Thread(delegate()
        {
            try
            {
                string line;
                while ((line = Console.In.ReadLine()) != null)
                {
                    HandleCommand(line);
                }
            }
            catch
            {
            }
        });
        thread.IsBackground = true;
        thread.Start();
    }

    private static void HandleCommand(string line)
    {
        if (String.IsNullOrWhiteSpace(line)) return;
        string[] parts = line.Trim().Split(new char[] { ' ', '\t' }, StringSplitOptions.RemoveEmptyEntries);
        if (parts.Length < 3 || !String.Equals(parts[0], "bypass", StringComparison.OrdinalIgnoreCase)) return;

        uint addr;
        int portValue;
        if (!TryParseIPv4(parts[1], out addr)) return;
        if (!Int32.TryParse(parts[2], out portValue) || portValue <= 0 || portValue > 65535) return;
        AddBypassTarget(addr, (ushort)portValue);
    }

    private static void AddBypassTarget(uint addr, ushort port)
    {
        lock (FlowLock)
        {
            BypassTargets[TargetKey(addr, port)] = new BypassTarget
            {
                Count = 1,
                ExpiresAt = DateTime.UtcNow.AddSeconds(10)
            };
        }
    }

    private static bool TryConsumeBypassTarget(uint addr, ushort port)
    {
        string key = TargetKey(addr, port);
        lock (FlowLock)
        {
            BypassTarget target;
            if (!BypassTargets.TryGetValue(key, out target)) return false;
            if (target.ExpiresAt < DateTime.UtcNow)
            {
                BypassTargets.Remove(key);
                return false;
            }

            target.Count--;
            if (target.Count <= 0) BypassTargets.Remove(key);
            return true;
        }
    }

    private static void AddBypassFlow(uint srcAddr, ushort srcPort, uint dstAddr, ushort dstPort)
    {
        lock (FlowLock)
        {
            BypassFlows[OriginalKey(srcAddr, srcPort, dstAddr, dstPort)] = DateTime.UtcNow.AddMinutes(2);
        }
    }

    private static bool IsBypassFlow(uint srcAddr, ushort srcPort, uint dstAddr, ushort dstPort, bool finOrRst)
    {
        string key = OriginalKey(srcAddr, srcPort, dstAddr, dstPort);
        lock (FlowLock)
        {
            DateTime expiresAt;
            if (!BypassFlows.TryGetValue(key, out expiresAt)) return false;
            if (expiresAt < DateTime.UtcNow)
            {
                BypassFlows.Remove(key);
                return false;
            }
            if (finOrRst)
            {
                BypassFlows.Remove(key);
            }
            else
            {
                BypassFlows[key] = DateTime.UtcNow.AddMinutes(2);
            }
            return true;
        }
    }

    private static void CleanupBypass(DateTime limit)
    {
        DateTime now = DateTime.UtcNow;
        lock (FlowLock)
        {
            List<string> expiredTargets = new List<string>();
            foreach (KeyValuePair<string, BypassTarget> item in BypassTargets)
            {
                if (item.Value.ExpiresAt < now) expiredTargets.Add(item.Key);
            }
            foreach (string key in expiredTargets) BypassTargets.Remove(key);

            List<string> expiredFlows = new List<string>();
            foreach (KeyValuePair<string, DateTime> item in BypassFlows)
            {
                if (item.Value < now || item.Value < limit) expiredFlows.Add(item.Key);
            }
            foreach (string key in expiredFlows) BypassFlows.Remove(key);
        }
    }

    private static bool TryParseIPv4(string value, out uint addr)
    {
        addr = 0;
        if (String.IsNullOrWhiteSpace(value)) return false;
        string[] parts = value.Split('.');
        if (parts.Length != 4) return false;
        uint result = 0;
        for (int i = 0; i < 4; i++)
        {
            int part;
            if (!Int32.TryParse(parts[i], out part) || part < 0 || part > 255) return false;
            result = (result << 8) | (uint)part;
        }
        addr = result;
        return true;
    }

    private static string TargetKey(uint addr, ushort port)
    {
        return addr + ":" + port;
    }

    private static void ZeroChecksums(byte[] packet)
    {
        int ipHeaderLength = (packet[0] & 0x0F) * 4;
        packet[10] = 0;
        packet[11] = 0;
        packet[ipHeaderLength + 16] = 0;
        packet[ipHeaderLength + 17] = 0;
    }

    private static bool IsOutbound(byte[] addr)
    {
        return (addr[10] & 0x02) != 0;
    }

    private static void SetOutbound(byte[] addr, bool value)
    {
        if (value)
        {
            addr[10] = (byte)(addr[10] | 0x02);
        }
        else
        {
            addr[10] = (byte)(addr[10] & ~0x02);
        }
    }

    private static void SetLoopback(byte[] addr, bool value)
    {
        if (value)
        {
            addr[10] = (byte)(addr[10] | 0x04);
        }
        else
        {
            addr[10] = (byte)(addr[10] & ~0x04);
        }
    }

    private static ushort ReadUInt16(byte[] buffer, int offset)
    {
        return (ushort)((buffer[offset] << 8) | buffer[offset + 1]);
    }

    private static uint ReadUInt32(byte[] buffer, int offset)
    {
        return ((uint)buffer[offset] << 24) |
               ((uint)buffer[offset + 1] << 16) |
               ((uint)buffer[offset + 2] << 8) |
               buffer[offset + 3];
    }

    private static void WriteUInt16(byte[] buffer, int offset, ushort value)
    {
        buffer[offset] = (byte)(value >> 8);
        buffer[offset + 1] = (byte)(value & 0xFF);
    }

    private static void WriteUInt32(byte[] buffer, int offset, uint value)
    {
        buffer[offset] = (byte)((value >> 24) & 0xFF);
        buffer[offset + 1] = (byte)((value >> 16) & 0xFF);
        buffer[offset + 2] = (byte)((value >> 8) & 0xFF);
        buffer[offset + 3] = (byte)(value & 0xFF);
    }

    private static string ToIp(uint value)
    {
        return ((value >> 24) & 0xFF) + "." +
               ((value >> 16) & 0xFF) + "." +
               ((value >> 8) & 0xFF) + "." +
               (value & 0xFF);
    }

    private static string ProxyKey(uint localAddr, uint targetAddr, ushort targetPort)
    {
        return localAddr + ":" + targetAddr + ":" + targetPort;
    }

    private static string OriginalKey(uint srcAddr, ushort srcPort, uint dstAddr, ushort dstPort)
    {
        return srcAddr + ":" + srcPort + ":" + dstAddr + ":" + dstPort;
    }

    private static string Escape(string value)
    {
        return (value ?? "").Replace("\\", "\\\\").Replace("\"", "\\\"");
    }

    private sealed class Flow
    {
        public uint ClientAddr;
        public ushort ClientPort;
        public uint TargetAddr;
        public ushort TargetPort;
        public DateTime LastSeen;
    }

    private sealed class BypassTarget
    {
        public int Count;
        public DateTime ExpiresAt;
    }
}
