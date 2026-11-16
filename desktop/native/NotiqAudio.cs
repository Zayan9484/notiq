// NotiqAudio.exe (CueNoteAudio.exe before 0.11.0): records what this PC plays (Windows WASAPI loopback of the default output device) and writes it
// to standard output for the NOTIQ desktop app, without any screen recording. It never records the microphone.
//   Output: the line "CUENOTE-AUDIO 48000\n", then mono 32-bit float samples (little-endian) at 48 kHz, in real time.
//   While nothing plays, Windows delivers no sound, so silence is written to keep the stream in step with the clock.
//   If the output device changes (headphones plugged in), it follows the new default device.
//   It stops when its standard input closes (the app quits or stops recording). Errors go to standard error.
// Built with the C# compiler that ships with Windows (.NET Framework 4): scripts/build-desktop-audio.mjs.
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
class MMDeviceEnumeratorComObject { }

[ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceEnumerator
{
    [PreserveSig] int EnumAudioEndpoints(int dataFlow, int stateMask, out IntPtr devices);
    [PreserveSig] int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice device);
}

[ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDevice
{
    [PreserveSig] int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object iface);
}

[ComImport, Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioClient
{
    [PreserveSig] int Initialize(int shareMode, int streamFlags, long bufferDuration, long periodicity, IntPtr format, IntPtr sessionGuid);
    [PreserveSig] int GetBufferSize(out uint frames);
    [PreserveSig] int GetStreamLatency(out long latency);
    [PreserveSig] int GetCurrentPadding(out uint padding);
    [PreserveSig] int IsFormatSupported(int shareMode, IntPtr format, out IntPtr closest);
    [PreserveSig] int GetMixFormat(out IntPtr format);
    [PreserveSig] int GetDevicePeriod(out long defaultPeriod, out long minimumPeriod);
    [PreserveSig] int Start();
    [PreserveSig] int Stop();
    [PreserveSig] int Reset();
    [PreserveSig] int SetEventHandle(IntPtr handle);
    [PreserveSig] int GetService(ref Guid iid, [MarshalAs(UnmanagedType.IUnknown)] out object service);
}

[ComImport, Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioCaptureClient
{
    [PreserveSig] int GetBuffer(out IntPtr data, out uint frames, out uint flags, out ulong devicePosition, out ulong qpcPosition);
    [PreserveSig] int ReleaseBuffer(uint frames);
    [PreserveSig] int GetNextPacketSize(out uint frames);
}

class NotiqAudio
{
    const int OUT_RATE = 48000;
    const int CLSCTX_ALL = 23;
    const int AUDCLNT_STREAMFLAGS_LOOPBACK = 0x00020000;
    const uint AUDCLNT_BUFFERFLAGS_SILENT = 0x2;
    static readonly Guid IID_IAudioClient = new Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2");
    static readonly Guid IID_IAudioCaptureClient = new Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317");
    static readonly Guid SUBTYPE_FLOAT = new Guid("00000003-0000-0010-8000-00aa00389b71");

    static volatile bool stopping;
    static Stream output;
    static long written;          // samples written at OUT_RATE
    static double resamplePos;     // position in source frames for the next output sample
    static float lastSample;

    // The open device.
    static IAudioClient client;
    static IAudioCaptureClient capture;
    static int channels, inRate, bits;
    static bool isFloat;

    static int Main()
    {
        output = Console.OpenStandardOutput();
        var header = System.Text.Encoding.ASCII.GetBytes("CUENOTE-AUDIO " + OUT_RATE + "\n");
        output.Write(header, 0, header.Length);
        output.Flush();
        // Stop when the app closes our standard input.
        new Thread(() => { try { var input = Console.OpenStandardInput(); var b = new byte[16]; while (input.Read(b, 0, b.Length) > 0) { } } catch { } stopping = true; }) { IsBackground = true }.Start();

        var clock = Stopwatch.StartNew();
        bool reported = false;
        while (!stopping)
        {
            if (capture == null)
            {
                string error = Open();
                if (error != null && !reported) { Console.Error.WriteLine("NotiqAudio: " + error); reported = true; }
                if (error == null) reported = false;
            }
            if (capture != null && !ReadPackets()) Close();   // device gone: open the new default next time
            // Keep the stream in real time: silence for any stretch Windows did not deliver (nothing playing).
            long due = (long)(clock.Elapsed.TotalSeconds * OUT_RATE) - OUT_RATE / 10;
            if (due > written) WriteSilence((int)Math.Min(due - written, OUT_RATE));
            try { output.Flush(); } catch { return 0; }
            Thread.Sleep(10);
        }
        Close();
        return 0;
    }

    static string Open()
    {
        try
        {
            var enumerator = (IMMDeviceEnumerator)new MMDeviceEnumeratorComObject();
            IMMDevice device;
            int hr = enumerator.GetDefaultAudioEndpoint(0 /* render */, 0 /* console */, out device);
            if (hr != 0 || device == null) return "no output device (0x" + hr.ToString("X8") + ")";
            object o;
            Guid iid = IID_IAudioClient;
            hr = device.Activate(ref iid, CLSCTX_ALL, IntPtr.Zero, out o);
            if (hr != 0) return "cannot open the output device (0x" + hr.ToString("X8") + ")";
            var c = (IAudioClient)o;
            IntPtr fmt;
            hr = c.GetMixFormat(out fmt);
            if (hr != 0) return "cannot read the sound format (0x" + hr.ToString("X8") + ")";
            ushort tag = (ushort)Marshal.ReadInt16(fmt, 0);
            channels = Marshal.ReadInt16(fmt, 2);
            inRate = Marshal.ReadInt32(fmt, 4);
            bits = Marshal.ReadInt16(fmt, 14);
            isFloat = tag == 3 || (tag == 0xFFFE && new Guid(ReadBytes(fmt, 24, 16)) == SUBTYPE_FLOAT);
            hr = c.Initialize(0 /* shared */, AUDCLNT_STREAMFLAGS_LOOPBACK, 10000000 /* 1 s */, 0, fmt, IntPtr.Zero);
            Marshal.FreeCoTaskMem(fmt);
            if (hr != 0) return "cannot record the PC's sound (0x" + hr.ToString("X8") + ")";
            iid = IID_IAudioCaptureClient;
            hr = c.GetService(ref iid, out o);
            if (hr != 0) return "cannot record the PC's sound (0x" + hr.ToString("X8") + ")";
            hr = c.Start();
            if (hr != 0) return "cannot start recording the PC's sound (0x" + hr.ToString("X8") + ")";
            client = c;
            capture = (IAudioCaptureClient)o;
            resamplePos = 0;
            return null;
        }
        catch (Exception e)
        {
            return e.Message;
        }
    }

    static void Close()
    {
        try { if (client != null) client.Stop(); } catch { }
        if (capture != null) Marshal.ReleaseComObject(capture);
        if (client != null) Marshal.ReleaseComObject(client);
        capture = null;
        client = null;
    }

    static byte[] ReadBytes(IntPtr p, int offset, int n)
    {
        var b = new byte[n];
        Marshal.Copy(IntPtr.Add(p, offset), b, 0, n);
        return b;
    }

    // Reads what Windows has, as mono at OUT_RATE. False if the device went away.
    static bool ReadPackets()
    {
        uint packet;
        if (capture.GetNextPacketSize(out packet) != 0) return false;
        while (packet > 0)
        {
            IntPtr data; uint frames, flags; ulong devPos, qpc;
            if (capture.GetBuffer(out data, out frames, out flags, out devPos, out qpc) != 0) return false;
            var mono = new float[frames];
            if ((flags & AUDCLNT_BUFFERFLAGS_SILENT) == 0)
            {
                int bytesPerSample = bits / 8, frameBytes = bytesPerSample * channels;
                var raw = new byte[frames * frameBytes];
                Marshal.Copy(data, raw, 0, raw.Length);
                for (int f = 0; f < frames; f++)
                {
                    float sum = 0;
                    for (int ch = 0; ch < channels; ch++)
                    {
                        int at = f * frameBytes + ch * bytesPerSample;
                        if (isFloat) sum += BitConverter.ToSingle(raw, at);
                        else if (bits == 16) sum += BitConverter.ToInt16(raw, at) / 32768f;
                        else if (bits == 24) sum += ((raw[at] << 8 | raw[at + 1] << 16 | raw[at + 2] << 24) >> 8) / 8388608f;
                        else if (bits == 32) sum += BitConverter.ToInt32(raw, at) / 2147483648f;
                    }
                    mono[f] = sum / channels;
                }
            }
            if (capture.ReleaseBuffer(frames) != 0) return false;
            WriteResampled(mono);
            if (capture.GetNextPacketSize(out packet) != 0) return false;
        }
        return true;
    }

    // Linear resampling from the device rate to OUT_RATE.
    static void WriteResampled(float[] mono)
    {
        if (mono.Length == 0) return;
        double step = (double)inRate / OUT_RATE;
        var outBuf = new System.Collections.Generic.List<float>((int)(mono.Length / step) + 2);
        while (resamplePos < mono.Length)
        {
            int i = (int)resamplePos;
            double frac = resamplePos - i;
            float a = i == 0 && frac < 0 ? lastSample : mono[i];
            float b = i + 1 < mono.Length ? mono[i + 1] : mono[i];
            outBuf.Add((float)(a + (b - a) * frac));
            resamplePos += step;
        }
        resamplePos -= mono.Length;
        lastSample = mono[mono.Length - 1];
        Write(outBuf.ToArray());
    }

    static void WriteSilence(int n) { Write(new float[n]); }

    static void Write(float[] samples)
    {
        var bytes = new byte[samples.Length * 4];
        Buffer.BlockCopy(samples, 0, bytes, 0, bytes.Length);
        try { output.Write(bytes, 0, bytes.Length); } catch { stopping = true; }
        written += samples.Length;
    }
}
