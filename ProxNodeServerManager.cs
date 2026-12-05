// ProxNode Server Manager. Rebuild with build-manager.bat (the built-in .NET 4 csc only knows C# 5).
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

[assembly: AssemblyTitle("ProxNode Server Manager")]
[assembly: AssemblyProduct("ProxNode")]
[assembly: AssemblyVersion("2.4.0.0")]

namespace ProxNodeServerManager
{
    /// <summary>One supervised child process: start, stop, restart, and restart again if it dies on its own.</summary>
    class Service
    {
        public string Name;
        public int Port;
        public Func<ProcessStartInfo> Describe; // returns null (after logging why) if it cannot start
        public Action<string, string> Log;
        public Action Changed;
        public Control Ui;

        Process proc;
        bool wanted;
        DateTime startedAt;
        int delaySec;
        readonly System.Windows.Forms.Timer retry = new System.Windows.Forms.Timer();

        public Service()
        {
            retry.Tick += delegate { retry.Stop(); if (wanted) Launch(); };
        }

        public bool Running { get { return proc != null; } }
        public bool Waiting { get { return wanted && proc == null; } }

        public void Start()
        {
            if (proc != null) return;
            wanted = true;
            delaySec = 0;
            retry.Stop();
            Launch();
        }

        public void Stop()
        {
            wanted = false;
            retry.Stop();
            Process p = proc;
            proc = null;
            if (p != null)
            {
                Log(Name, "Stopping...");
                KillTree(p.Id);
                try { p.WaitForExit(5000); } catch (Exception) { }
                Log(Name, "Stopped.");
            }
            Changed();
        }

        public void Restart()
        {
            Stop();
            Start();
        }

        void Launch()
        {
            try
            {
                ProcessStartInfo info = Describe();
                if (info == null) { wanted = false; Changed(); return; }
                FreePort(Port);
                info.UseShellExecute = false;
                info.CreateNoWindow = true;
                info.RedirectStandardOutput = true;
                info.RedirectStandardError = true;
                info.StandardOutputEncoding = Encoding.UTF8;
                info.StandardErrorEncoding = Encoding.UTF8;

                Process p = new Process();
                p.StartInfo = info;
                p.OutputDataReceived += delegate(object s, DataReceivedEventArgs e) { if (e.Data != null) Post(delegate { Log(Name, e.Data); }); };
                p.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e) { if (e.Data != null) Post(delegate { Log(Name, e.Data); }); };
                p.EnableRaisingEvents = true;
                p.Exited += delegate { Post(delegate { OnExited(p); }); };
                Log(Name, "Starting: " + info.FileName + " " + info.Arguments);
                proc = p;
                startedAt = DateTime.UtcNow;
                p.Start();
                p.BeginOutputReadLine();
                p.BeginErrorReadLine();
            }
            catch (Exception ex)
            {
                proc = null;
                Log(Name, "ERROR: could not start: " + ex.Message);
                ScheduleRetry();
            }
            Changed();
        }

        void OnExited(Process p)
        {
            if (p != proc) return; // stopped or replaced on purpose
            int code = -1;
            try { code = p.ExitCode; } catch (Exception) { }
            proc = null;
            if ((DateTime.UtcNow - startedAt).TotalSeconds > 60) delaySec = 0;
            Log(Name, "ERROR: exited unexpectedly (code " + code + ").");
            ScheduleRetry();
            Changed();
        }

        // 2, 4, 8, 16, 30 s: a server that cannot boot must not spin.
        void ScheduleRetry()
        {
            if (!wanted) return;
            delaySec = delaySec == 0 ? 2 : Math.Min(30, delaySec * 2);
            Log(Name, "Restarting in " + delaySec + " s...");
            retry.Interval = delaySec * 1000;
            retry.Start();
        }

        void Post(MethodInvoker action)
        {
            try { if (Ui.IsHandleCreated && !Ui.IsDisposed) Ui.BeginInvoke(action); }
            catch (InvalidOperationException) { }
        }

        static string RunHidden(string file, string args)
        {
            ProcessStartInfo info = new ProcessStartInfo(file, args);
            info.UseShellExecute = false;
            info.CreateNoWindow = true;
            info.RedirectStandardOutput = true;
            using (Process p = Process.Start(info))
            {
                string output = p.StandardOutput.ReadToEnd();
                p.WaitForExit(5000);
                return output;
            }
        }

        static void KillTree(int pid)
        {
            try { RunHidden("taskkill.exe", "/pid " + pid + " /t /f"); }
            catch (Exception) { }
        }

        /// <summary>Kills whatever still listens on the port, e.g. a server left behind by a closed window.</summary>
        void FreePort(int port)
        {
            try
            {
                HashSet<int> pids = new HashSet<int>();
                foreach (string line in RunHidden("netstat.exe", "-ano -p TCP").Split('\n').Concat(RunHidden("netstat.exe", "-ano -p TCPv6").Split('\n')))
                {
                    string[] f = line.Split(new char[] { ' ', '\r' }, StringSplitOptions.RemoveEmptyEntries);
                    int pid;
                    // A listener has no remote port, which does not depend on the Windows display language.
                    if (f.Length >= 5 && f[1].EndsWith(":" + port) && f[2].EndsWith(":0") && int.TryParse(f[f.Length - 1], out pid) && pid > 4)
                        pids.Add(pid);
                }
                foreach (int pid in pids)
                {
                    Log(Name, "Port " + port + " is taken by process " + pid + "; ending it.");
                    KillTree(pid);
                }
            }
            catch (Exception ex) { Log(Name, "Could not check port " + port + ": " + ex.Message); }
        }
    }

    /// <summary>
    /// %APPDATA%\ProxNodeServerManager\config.json: the last target and one admin key per server, so a key is
    /// only ever sent to the server it was typed for. Keys are encrypted for this Windows user (DPAPI).
    /// </summary>
    class Config
    {
        public string Url = "";
        public Dictionary<string, string> Keys = new Dictionary<string, string>();

        static string FilePath
        {
            get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), @"ProxNodeServerManager\config.json"); }
        }

        public static Config Load(Action<string> warn)
        {
            try
            {
                if (File.Exists(FilePath))
                    return new JavaScriptSerializer().Deserialize<Config>(File.ReadAllText(FilePath)) ?? new Config();
            }
            catch (Exception ex) { warn("Could not read config.json: " + ex.Message); }
            return new Config();
        }

        public void Save()
        {
            Directory.CreateDirectory(Path.GetDirectoryName(FilePath));
            File.WriteAllText(FilePath, new JavaScriptSerializer().Serialize(this));
        }

        public string KeyFor(string url)
        {
            string stored;
            if (Keys == null || !Keys.TryGetValue(url, out stored)) return "";
            try { return Encoding.UTF8.GetString(ProtectedData.Unprotect(Convert.FromBase64String(stored), null, DataProtectionScope.CurrentUser)); }
            catch (Exception) { return ""; }
        }

        public void SetKey(string url, string key)
        {
            if (Keys == null) Keys = new Dictionary<string, string>();
            Keys[url] = Convert.ToBase64String(ProtectedData.Protect(Encoding.UTF8.GetBytes(key), null, DataProtectionScope.CurrentUser));
        }
    }

    static class Theme
    {
        public static readonly Color Window = Hex(0x0D1117);
        public static readonly Color Surface = Hex(0x161B22);
        public static readonly Color Border = Hex(0x21262D);
        public static readonly Color Text = Hex(0xF0F6FC);
        public static readonly Color Muted = Hex(0x8B949E);
        public static readonly Color Green = Hex(0x238636);
        public static readonly Color Blue = Hex(0x1F6FEB);
        public static readonly Color Red = Hex(0xDA3633);
        public static readonly Color Amber = Hex(0x9E6A03);
        public static readonly Color Selection = Hex(0x1C3A5E);

        static Color Hex(int rgb) { return Color.FromArgb((rgb >> 16) & 255, (rgb >> 8) & 255, rgb & 255); }

        [DllImport("uxtheme.dll", CharSet = CharSet.Unicode)]
        static extern int SetWindowTheme(IntPtr hwnd, string app, string idList);
        [DllImport("dwmapi.dll")]
        static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, ref int value, int size);

        // Both are cosmetic and absent on old Windows.
        public static void DarkScrollbars(Control c)
        {
            c.HandleCreated += delegate { try { SetWindowTheme(c.Handle, "DarkMode_Explorer", null); } catch (Exception) { } };
        }

        public static void DarkTitleBar(Form f)
        {
            f.HandleCreated += delegate
            {
                int on = 1;
                try { DwmSetWindowAttribute(f.Handle, 20, ref on, 4); } catch (Exception) { }
            };
        }

        public static Button Button(string text, Color color, Action click)
        {
            Button b = new Button();
            b.Text = text;
            b.AutoSize = true;
            b.MinimumSize = new Size(76, 34);
            b.Padding = new Padding(8, 0, 8, 0);
            b.Margin = new Padding(0, 0, 8, 8);
            b.FlatStyle = FlatStyle.Flat;
            b.FlatAppearance.BorderSize = 0;
            b.BackColor = color;
            b.ForeColor = Color.White;
            b.Cursor = Cursors.Hand;
            b.UseVisualStyleBackColor = false;
            b.EnabledChanged += delegate { b.BackColor = b.Enabled ? color : Border; };
            // WinForms draws disabled flat text nearly black, which vanishes on a dark surface.
            b.Paint += delegate(object s, PaintEventArgs e)
            {
                if (b.Enabled) return;
                e.Graphics.Clear(Border);
                TextRenderer.DrawText(e.Graphics, b.Text, b.Font, b.ClientRectangle, Muted,
                    TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter);
            };
            if (click != null) b.Click += delegate { click(); };
            return b;
        }

        public static Label Label(string text, Color color)
        {
            Label l = new Label();
            l.Text = text;
            l.AutoSize = true;
            l.ForeColor = color;
            l.UseMnemonic = false;
            l.Margin = new Padding(0, 8, 8, 8);
            return l;
        }

        public static Label Heading(string text)
        {
            Label l = Label(text, Text);
            l.Font = new Font("Segoe UI Semibold", 11F);
            l.Margin = new Padding(0, 4, 8, 8);
            return l;
        }

        public static TextBox TextBox(int width)
        {
            TextBox t = new TextBox();
            t.Width = width;
            t.BorderStyle = BorderStyle.FixedSingle;
            t.BackColor = Window;
            t.ForeColor = Text;
            t.Margin = new Padding(0, 5, 12, 8);
            return t;
        }

        public static FlowLayoutPanel Row(params Control[] items)
        {
            FlowLayoutPanel p = new FlowLayoutPanel();
            p.Dock = DockStyle.Top;
            p.AutoSize = true;
            p.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            p.Margin = new Padding(0);
            p.Controls.AddRange(items);
            return p;
        }

        /// <summary>A bordered surface. The first control fills it; the others stack above it in order.</summary>
        public static Panel Card(Control fill, params Control[] top)
        {
            Panel card = new Panel();
            card.Dock = DockStyle.Fill;
            card.BackColor = Surface;
            card.Padding = new Padding(14);
            card.Margin = new Padding(6);
            if (fill != null) card.Controls.Add(fill);
            for (int i = top.Length - 1; i >= 0; i--) card.Controls.Add(top[i]);
            card.Paint += delegate(object s, PaintEventArgs e) { ControlPaint.DrawBorder(e.Graphics, card.ClientRectangle, Border, ButtonBorderStyle.Solid); };
            card.Resize += delegate { card.Invalidate(); };
            return card;
        }
    }

    class MainForm : Form
    {
        const string FallbackDir = @"C:\ProxNode\Server";
        const string LiveKitExe = @"C:\livekit\livekit-server.exe";
        const string LiveKitArgs = "--dev --bind 0.0.0.0";
        const string RemotePreset = "Remote (https://proxnode.co.nz)";
        const string LocalPreset = "Local (http://127.0.0.1:3001)";
        // The server's own fallback when it has no admin.key (src/admin.ts). Only ever sent to this PC.
        const string DefaultAdminKey = "proxnode-admin-2026";
        const int RequestTimeoutMs = 15000;

        readonly string serverDir;
        readonly Service liveKit, server;
        Config config;

        // The connected server. Requests use these, never the text boxes, so half-typed input changes nothing.
        string url = "", key = "";
        int generation; // bumped on every (re)connect: replies belonging to an older one are dropped
        int edits;      // a state fetched before the latest edit is stale and gets dropped
        bool live, fetching, fetchingAudit, busy, filling;
        int freeMinutes = 30;
        List<Dictionary<string, object>> users = new List<Dictionary<string, object>>();
        string selectedUser;
        List<Dictionary<string, object>> audit = new List<Dictionary<string, object>>();

        ComboBox cmbTarget, cmbPlan;
        TextBox txtKey, txtSearch, txtUser, txtPass, txtChan, txtPin, txtEscrow, txtCodes, txtDevices, txtAuditSearch;
        Button btnShow;
        Label badge, status, userCount, insName, insInfo, lblSeats, lblService1, lblService2, lblLocalNote, lblRooms;
        Button btnFree, btnPro, btnLifetime, btnSeatDown, btnSeatUp, btnEscrow, btnCopyEscrow, btnExtend, btnQuota, btnDevices, btnDelete;
        Button btnSaveUser, btnGenerate, btnSaveChannel, btnDeleteChannel, btnCloseRoom, btnUnrevoke, btnCopyDevices;
        Label auditCount;
        string auditError = "";
        DataGridView gridUsers, gridVouchers, gridRevoked, gridAudit;
        TreeView treeChannels;
        Button btnNewFolder;
        Label lblTarget;
        NumericUpDown numCodes, numRetention;
        Button btnSaveRetention, btnNewServer, btnNewSub;
        // Lower-case room names of the landing hub lobbies, which cannot be deleted.
        readonly HashSet<string> hubLobbies = new HashSet<string>();
        bool retentionEdited, showingRetention;
        const int MaxSubCategoryDepth = 4;

        /// <summary>What a node of the channel tree stands for.</summary>
        class TreeItem
        {
            public string Kind; // region, category, folder, server, channel, other
            public string Region, Category;
            /// <summary>The sub-category path inside the server; empty at its root.</summary>
            public string[] Path = new string[0];
            public string ServerId, ServerName, Room, DeletePath;
        }

        // Lower-case room name -> /admin path that deletes that server or sub-channel.
        readonly Dictionary<string, string> treeDeletes = new Dictionary<string, string>();
        FlowLayoutPanel localControls;
        RichTextBox logs;
        CheckBox chkVerbose;
        readonly List<Button> tabButtons = new List<Button>();
        readonly List<Control> tabPages = new List<Control>();
        readonly System.Windows.Forms.Timer poll = new System.Windows.Forms.Timer();

        static string ResolveServerDir()
        {
            string[] candidates = { AppDomain.CurrentDomain.BaseDirectory, Directory.GetCurrentDirectory(), FallbackDir };
            string found = candidates.FirstOrDefault(d => File.Exists(Path.Combine(d, "package.json")));
            return found == null ? FallbackDir : found.TrimEnd('\\');
        }

        bool HasServerFolder { get { return File.Exists(Path.Combine(serverDir, "package.json")); } }

        public MainForm()
        {
            serverDir = ResolveServerDir();
            liveKit = NewService("LIVEKIT", 7880, DescribeLiveKit);
            server = NewService("SERVER", 3001, DescribeServer);
            BuildUi();
            config = Config.Load(delegate(string m) { AppendLog("SYSTEM", "ERROR: " + m); });

            // A manager sitting in a server folder on the server itself starts on Local.
            string saved = config.Url ?? "";
            if (saved.Length == 0) saved = serverDir == FallbackDir && HasServerFolder ? "http://127.0.0.1:3001" : "https://proxnode.co.nz";
            cmbTarget.Text = saved == "https://proxnode.co.nz" ? RemotePreset : saved == "http://127.0.0.1:3001" ? LocalPreset : saved;
            // auto-deploy.ps1 passes --autostart; the saved target is left as it is.
            bool autostart = Environment.GetCommandLineArgs().Skip(1).Contains("--autostart", StringComparer.OrdinalIgnoreCase);
            if (autostart) cmbTarget.Text = LocalPreset;
            TargetChanged();

            poll.Interval = 4000;
            poll.Tick += delegate { if (live) RefreshState(); };
            poll.Start();
            Shown += delegate
            {
                AppendLog("SYSTEM", HasServerFolder ? "Server folder: " + serverDir : "No server folder on this PC: remote management only.");
                if (autostart) StartServer();
                if (txtKey.Text.Length > 0) Connect(false);
            };
            FormClosing += OnClosingForm;
        }

        // ---------- Local processes ----------

        /// <summary>--autostart: the whole stack, as "Start All". The token server alone answers /token and /health
        /// while Caddy's /livekit upstream is down, so every client joins a channel it cannot connect to.</summary>
        void StartServer()
        {
            liveKit.Start();
            server.Start();
        }

        Service NewService(string name, int port, Func<ProcessStartInfo> describe)
        {
            Service s = new Service();
            s.Name = name;
            s.Port = port;
            s.Describe = describe;
            s.Log = AppendLog;
            s.Ui = this;
            s.Changed = delegate { UpdateServiceLabels(); };
            return s;
        }

        ProcessStartInfo DescribeLiveKit()
        {
            if (!File.Exists(LiveKitExe)) { AppendLog("LIVEKIT", "ERROR: missing " + LiveKitExe); return null; }
            ProcessStartInfo info = new ProcessStartInfo(LiveKitExe, LiveKitArgs);
            info.WorkingDirectory = Path.GetDirectoryName(LiveKitExe);
            return info;
        }

        // Always through cmd.exe and .cmd shims, so the PowerShell execution policy (npm.ps1) never applies.
        ProcessStartInfo DescribeServer()
        {
            if (!HasServerFolder) { AppendLog("SERVER", "ERROR: no package.json in " + serverDir); return null; }
            ProcessStartInfo info = new ProcessStartInfo("cmd.exe", "/d /c npm.cmd start");
            info.WorkingDirectory = serverDir;
            return info;
        }

        void OnClosingForm(object sender, FormClosingEventArgs e)
        {
            bool active = liveKit.Running || liveKit.Waiting || server.Running || server.Waiting;
            if (active && e.CloseReason == CloseReason.UserClosing &&
                MessageBox.Show(this, "Closing the manager stops the local server. Close it?", Text, MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes)
            {
                e.Cancel = true;
                return;
            }
            poll.Stop();
            server.Stop();
            liveKit.Stop();
        }

        void UpdateServiceLabels()
        {
            if (lblService2 == null) return;
            SetServiceLabel(lblService1, "LiveKit SFU :7880", liveKit);
            SetServiceLabel(lblService2, "Token Server :3001", server);
        }

        static void SetServiceLabel(Label label, string title, Service s)
        {
            label.Text = title + ":  " + (s.Running ? "RUNNING" : s.Waiting ? "RESTARTING" : "STOPPED");
            label.ForeColor = s.Running ? Color.LimeGreen : s.Waiting ? Color.Orange : Theme.Muted;
        }

        // ---------- Connection ----------

        /// <summary>"Remote (https://host)", "https://host" or a bare host; null if it is not an address.</summary>
        static Uri ParseTarget(string text)
        {
            string t = (text ?? "").Trim();
            Match preset = Regex.Match(t, @"\((.+)\)$");
            if (preset.Success) t = preset.Groups[1].Value.Trim();
            if (t.Length == 0) return null;
            if (t.IndexOf("://", StringComparison.Ordinal) < 0)
                t = (Regex.IsMatch(t, @"^(localhost|127\.0\.0\.1)(:|/|$)", RegexOptions.IgnoreCase) ? "http://" : "https://") + t;
            Uri uri;
            if (!Uri.TryCreate(t, UriKind.Absolute, out uri) || (uri.Scheme != "http" && uri.Scheme != "https")) return null;
            return uri;
        }

        static string BaseUrl(Uri uri)
        {
            string path = uri.AbsolutePath.TrimEnd('/');
            if (path.EndsWith("/admin", StringComparison.OrdinalIgnoreCase)) path = path.Substring(0, path.Length - 6);
            return uri.GetLeftPart(UriPartial.Authority) + path;
        }

        string LocalAdminKey()
        {
            try
            {
                string file = Path.Combine(serverDir, "admin.key");
                if (File.Exists(file)) return File.ReadAllText(file).Trim();
            }
            catch (Exception ex) { AppendLog("SYSTEM", "ERROR: could not read admin.key: " + ex.Message); }
            return "";
        }

        void TargetChanged()
        {
            Uri uri = ParseTarget(cmbTarget.Text);
            Disconnect();
            string typed = "";
            if (uri != null)
            {
                // admin.key belongs to the server in this folder, so it wins locally and is never sent elsewhere.
                if (uri.IsLoopback) typed = LocalAdminKey();
                if (typed.Length == 0) typed = config.KeyFor(BaseUrl(uri));
                if (typed.Length == 0 && uri.IsLoopback && HasServerFolder) typed = DefaultAdminKey;
            }
            txtKey.Text = typed;

            bool local = uri != null && uri.IsLoopback && HasServerFolder;
            foreach (Button b in localControls.Controls.OfType<Button>()) b.Enabled = local;
            lblLocalNote.Text = local
                ? "Controlling the server in " + serverDir + "   |   LAN IP: " + LanIps()
                : "Process controls need a 127.0.0.1 / localhost target and a server folder with package.json.";
        }

        void Disconnect()
        {
            generation++;
            live = fetching = fetchingAudit = busy = false;
            url = key = "";
            ClearData();
            SetBadge("Not connected", Theme.Border);
            ClearStatusError("Ready"); // an error from the previous connection no longer applies
        }

        void ClearStatusError(string text)
        {
            if (status.ForeColor != Color.Tomato) return;
            status.Text = text;
            status.ForeColor = Theme.Muted;
        }

        void Connect(bool remember)
        {
            Uri uri = ParseTarget(cmbTarget.Text);
            if (uri == null) { Warn("Enter a server address, for example https://proxnode.co.nz"); return; }
            string typed = txtKey.Text.Trim();
            if (typed.Length == 0) { Warn("Enter the admin key of " + uri.Authority + "."); return; }
            if (typed.Any(c => c < 32 || c > 126)) { Warn("The admin key may only contain plain ASCII characters."); return; }
            if (remember && uri.Scheme == "http" && !uri.IsLoopback &&
                !Confirm(uri.Authority + " is not encrypted: the admin key would cross the network in clear text. Connect anyway?")) return;

            string next = BaseUrl(uri);
            if (next != url || typed != key) Disconnect();
            url = next;
            key = typed;
            live = true;
            if (remember)
            {
                try
                {
                    config.Url = url;
                    config.SetKey(url, key);
                    config.Save();
                }
                catch (Exception ex) { AppendLog("SYSTEM", "ERROR: could not save config.json: " + ex.Message); }
            }
            SetBadge("Connecting...", Theme.Amber);
            RefreshState();
        }

        void SetBadge(string text, Color color)
        {
            badge.Text = text;
            badge.BackColor = color;
        }

        // ---------- /admin API: the server is the only reader and writer of its data ----------

        static Dictionary<string, object> Parse(string json)
        {
            JavaScriptSerializer serializer = new JavaScriptSerializer();
            serializer.MaxJsonLength = int.MaxValue;
            return serializer.Deserialize<Dictionary<string, object>>(json);
        }

        static Dictionary<string, object> Send(string method, string address, string adminKey, object body)
        {
            HttpWebRequest request = (HttpWebRequest)WebRequest.Create(address);
            request.Method = method;
            request.Timeout = request.ReadWriteTimeout = RequestTimeoutMs;
            request.AllowAutoRedirect = false; // the key header must not follow a redirect to another host
            if (request.RequestUri.IsLoopback) request.Proxy = null;
            request.Headers["x-admin-key"] = adminKey;
            if (method != "GET")
            {
                byte[] data = Encoding.UTF8.GetBytes(body == null ? "" : new JavaScriptSerializer().Serialize(body));
                request.ContentType = "application/json";
                request.ContentLength = data.Length;
                using (Stream stream = request.GetRequestStream()) stream.Write(data, 0, data.Length);
            }
            using (HttpWebResponse response = (HttpWebResponse)request.GetResponse())
            {
                if ((int)response.StatusCode >= 300)
                    throw new InvalidOperationException("The server redirected to " + response.Headers["Location"] + "; enter that address as the target.");
                using (StreamReader reader = new StreamReader(response.GetResponseStream(), Encoding.UTF8))
                    return Parse(reader.ReadToEnd());
            }
        }

        static string ErrorText(Exception error, Uri address, out int code)
        {
            code = 0;
            WebException web = error as WebException;
            HttpWebResponse response = web == null ? null : web.Response as HttpWebResponse;
            if (response == null)
            {
                // .NET words this as "the remote server" even for 127.0.0.1.
                return address.IsLoopback && web != null && web.Status == WebExceptionStatus.ConnectFailure
                    ? "The local server at " + address.Authority + " is not answering. Is it running?"
                    : error.Message;
            }
            code = (int)response.StatusCode;
            try
            {
                using (StreamReader reader = new StreamReader(response.GetResponseStream()))
                {
                    string text = Convert.ToString(Parse(reader.ReadToEnd())["error"]);
                    // Only a server from before regions answers with the bare message.
                    return text == "Unknown category" ? text + " (the server is out of date: update and restart it)" : text;
                }
            }
            catch (Exception)
            {
                if (code == 502 || code == 503 || code == 504)
                    return "HTTP " + code + ": the proxy is up but the token server behind it is not answering.";
                if (code == 404) return "HTTP 404: this server has no such admin function. Update and restart it.";
                return "HTTP " + code + ": " + error.Message;
            }
        }

        /// <summary>Runs on a worker thread; calls back on the UI thread, unless the connection changed meanwhile.</summary>
        void Api(string method, string path, object body, Action<Dictionary<string, object>, long> done, Action<string, int> failed)
        {
            string address = url + path, adminKey = key;
            int asked = generation;
            ThreadPool.QueueUserWorkItem(delegate
            {
                Dictionary<string, object> reply = null;
                string error = null;
                int code = 0;
                Stopwatch watch = Stopwatch.StartNew();
                try { reply = Send(method, address, adminKey, body); }
                catch (Exception ex) { error = ErrorText(ex, new Uri(address), out code); }
                long ms = watch.ElapsedMilliseconds;
                try
                {
                    BeginInvoke((MethodInvoker)delegate
                    {
                        if (asked != generation) return;
                        if (error == null)
                        {
                            try { done(reply, ms); }
                            catch (Exception ex) { failed("Unexpected reply: " + ex.Message, 0); }
                        }
                        else failed(error, code);
                    });
                }
                catch (InvalidOperationException) { } // the window closed
            });
        }

        // Also works for a local server this window did not start.
        void RefreshState()
        {
            if (!live) return;
            RefreshAudit();
            if (fetching) return;
            fetching = true;
            int asOf = edits;
            Api("GET", "/admin/api/state", null,
                delegate(Dictionary<string, object> state, long ms)
                {
                    fetching = false;
                    if (asOf != edits) { RefreshState(); return; }
                    ShowState(state);
                    bool local = new Uri(url).IsLoopback;
                    SetBadge((local ? "Local" : "Remote") + " Online (" + ms + " ms)", Theme.Green);
                    ClearStatusError("Connected");
                },
                delegate(string error, int code)
                {
                    fetching = false;
                    if (code == 401)
                    {
                        live = false; // do not keep knocking with a wrong key
                        ClearData();
                        SetBadge("Admin key rejected", Theme.Red);
                    }
                    else SetBadge(treeChannels.Nodes.Count > 0 ? "Offline (data may be stale)" : "Offline", Theme.Red);
                    if (status.Text != "ERROR: " + error) AppendLog("SYSTEM", "ERROR: " + error);
                });
        }

        void RefreshAudit()
        {
            if (fetchingAudit) return;
            fetchingAudit = true;
            int asOf = edits;
            Api("GET", "/admin/api/audit", null,
                delegate(Dictionary<string, object> reply, long ms)
                {
                    fetchingAudit = false;
                    if (asOf != edits) { RefreshAudit(); return; }
                    audit = Records(reply, "entries");
                    auditError = "";
                    ShowAudit();
                },
                delegate(string error, int code)
                {
                    fetchingAudit = false;
                    // A wrong key is already handled by the state request.
                    auditError = code == 404 ? "This server has no audit log yet: update it."
                        : code == 401 ? "" : "Audit log not refreshed: " + error;
                    ShowAudit();
                });
        }

        void Edit(string method, string path, object body, string what, Action<Dictionary<string, object>> done)
        {
            if (!live) { Warn("Connect to a server first."); return; }
            if (busy) return;
            busy = true;
            edits++;
            UpdateActions();
            Api(method, path, body,
                delegate(Dictionary<string, object> reply, long ms)
                {
                    busy = false;
                    edits++;
                    AppendLog("SYSTEM", what + ": done.");
                    UpdateActions();
                    if (done != null) done(reply);
                    RefreshState();
                },
                delegate(string error, int code)
                {
                    busy = false;
                    edits++;
                    UpdateActions();
                    AppendLog("SYSTEM", "ERROR: " + what + " failed: " + error);
                    Warn(what + " failed: " + error);
                    RefreshState();
                });
        }

        // ---------- Showing the state ----------

        // An older server may omit newer fields.
        static string Str(Dictionary<string, object> r, string name)
        {
            object v;
            return r.TryGetValue(name, out v) ? Convert.ToString(v) : "";
        }

        static long Num(Dictionary<string, object> r, string name)
        {
            object v;
            return r.TryGetValue(name, out v) && v != null ? Convert.ToInt64(v) : 0;
        }

        static bool Flag(Dictionary<string, object> r, string name)
        {
            object v;
            return r.TryGetValue(name, out v) && v != null && Convert.ToBoolean(v);
        }

        static List<Dictionary<string, object>> Records(Dictionary<string, object> state, string name)
        {
            object v;
            return state.TryGetValue(name, out v) && v is ArrayList
                ? ((ArrayList)v).Cast<Dictionary<string, object>>().ToList()
                : new List<Dictionary<string, object>>();
        }

        static string PlanLabel(string plan)
        {
            return plan == "FREE" ? "T1 FREE" : plan == "MONTHLY" ? "T2 PRO" : plan == "LIFETIME" ? "T3 LIFETIME" : plan;
        }

        static string Date(long ms)
        {
            return ms <= 0 ? "" : new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc).AddMilliseconds(ms).ToLocalTime().ToString("yyyy-MM-dd");
        }

        static string Expiry(Dictionary<string, object> u)
        {
            string plan = Str(u, "planType");
            return plan == "MONTHLY" ? Date(Num(u, "tierExpiresAt")) : plan == "LIFETIME" ? "Perpetual" : "-";
        }

        static string Escrow(Dictionary<string, object> u)
        {
            return Str(u, "planType") != "LIFETIME" ? "-" : Flag(u, "escrowReleased") ? "Released" : "HELD";
        }

        static string Seats(Dictionary<string, object> u)
        {
            return Str(u, "accountId").Length > 0 ? Num(u, "devices") + "/" + Num(u, "maxDevices") : "-";
        }

        static string DateAndTime(long ms)
        {
            return ms <= 0 ? "" : new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc).AddMilliseconds(ms).ToLocalTime().ToString("yyyy-MM-dd HH:mm:ss");
        }

        static string[] DeviceIds(Dictionary<string, object> u)
        {
            return Records(u, "boundDevices").Select(d => Str(d, "deviceId")).ToArray();
        }

        static string DeviceDetails(Dictionary<string, object> u)
        {
            // An older server sends the count only.
            if (!u.ContainsKey("boundDevices")) return "Not reported by this server.";
            string[] blocks = Records(u, "boundDevices").Select(d =>
                Str(d, "deviceId") + Environment.NewLine +
                "  " + (Str(d, "label").Length > 0 ? Str(d, "label") : "(no label)") +
                "  |  last seen " + DateAndTime(Num(d, "lastSeenAt"))).ToArray();
            return blocks.Length > 0 ? string.Join(Environment.NewLine, blocks) : "No bound devices.";
        }

        string Quota(Dictionary<string, object> u)
        {
            long used = Num(u, "wanUsedSec") / 60;
            return Str(u, "tier") == "free"
                ? used + " / " + freeMinutes + " min"
                : "Unlimited" + (used > 0 ? " (" + used + "m)" : "");
        }

        /// <summary>Replaces the rows only when something changed, keeping the selection and scroll position.</summary>
        void Fill(DataGridView grid, List<string[]> rows)
        {
            Func<IEnumerable<string>, string> join = cells => string.Join("\t", cells.ToArray());
            IEnumerable<string> before = grid.Rows.Cast<DataGridViewRow>().Select(r => join((string[])r.Tag));
            if (before.SequenceEqual(rows.Select(r => join(r)))) return;
            string selected = SelectedKey(grid);
            int top = grid.FirstDisplayedScrollingRowIndex;
            filling = true;
            grid.Rows.Clear();
            foreach (string[] cells in rows)
            {
                // cells[0] is the row key; the rest are the visible columns.
                int i = grid.Rows.Add(cells.Skip(1).Cast<object>().ToArray());
                grid.Rows[i].Tag = cells;
            }
            grid.ClearSelection();
            grid.CurrentCell = null;
            foreach (DataGridViewRow row in grid.Rows)
                if (((string[])row.Tag)[0] == selected)
                {
                    grid.CurrentCell = row.Cells[0];
                    row.Selected = true;
                }
            if (top >= 0 && grid.Rows.Count > 0)
            {
                try { grid.FirstDisplayedScrollingRowIndex = Math.Min(top, grid.Rows.Count - 1); }
                catch (InvalidOperationException) { } // grid not visible yet
            }
            filling = false;
        }

        static string SelectedKey(DataGridView grid)
        {
            return grid.SelectedRows.Count > 0 ? ((string[])grid.SelectedRows[0].Tag)[0] : null;
        }

        void ShowState(Dictionary<string, object> state)
        {
            freeMinutes = (int)Num(state, "freeWanMinutes");
            users = Records(state, "users");
            ShowUsers();

            Fill(gridVouchers, Records(state, "vouchers").Select(v =>
                new string[] { Str(v, "code"), Str(v, "code"), PlanLabel(Str(v, "plan")), Date(Num(v, "createdAt")), "Copy Code", "Revoke" }).ToList());

            Fill(gridRevoked, Records(state, "revoked").Select(r =>
                new string[] { Str(r, "accountId"), Str(r, "accountId"), Str(r, "accountHash"), Date(Num(r, "revokedAt")),
                    "Reset Confirmed (" + Num(r, "confirmed") + "/" + Num(r, "total") + " devices)", "Remove from List" }).ToList());

            ShowRetention(state);
            int servers, channels;
            ShowTree(state, out servers, out channels);

            lblRooms.Text = servers + " servers  |  " + channels + " channels  |  " + Num(state, "activeSessions") + " sessions  |  uptime " +
                Num(state, "uptimeSeconds") / 60 + "m  |  updated " + DateTime.Now.ToString("HH:mm:ss");
            UpdateActions();
        }

        void ShowRetention(Dictionary<string, object> state)
        {
            // A refresh never overwrites a value that is being edited. Older servers do not send one.
            long hours = Num(state, "emptyRetentionHours");
            if (retentionEdited || hours < numRetention.Minimum || hours > numRetention.Maximum) return;
            showingRetention = true;
            numRetention.Value = hours;
            showingRetention = false;
        }

        static string People(Dictionary<string, object> room)
        {
            object list;
            return room != null && room.TryGetValue("participants", out list) && list is ArrayList
                ? string.Join(", ", ((ArrayList)list).Cast<object>().Select(o => Convert.ToString(o)).ToArray())
                : "";
        }

        static string Duration(long ms)
        {
            long minutes = (ms + 59999) / 60000;
            return minutes / 60 + "h " + minutes % 60 + "m";
        }

        static string PruneText(Dictionary<string, object> sub)
        {
            if (Flag(sub, "permanent")) return "Never";
            if (Num(sub, "activeCount") > 0) return "In use";
            long hides = Num(sub, "hidesInMs");
            return (hides > 0 ? "Hides " + Duration(hides) : "Hidden") + " / erase " + Duration(Num(sub, "erasedInMs"));
        }

        static string[] Strings(Dictionary<string, object> r, string name)
        {
            object list;
            return r.TryGetValue(name, out list) && list is ArrayList
                ? ((ArrayList)list).Cast<object>().Select(o => Convert.ToString(o)).ToArray()
                : new string[0];
        }

        /// <summary>Finds or adds the node of that key at position `at`, so expansion and selection survive a refresh.</summary>
        static TreeNode Node(TreeNodeCollection nodes, ref int at, string key, string text, TreeItem item, bool expand)
        {
            int found = -1;
            for (int i = at; i < nodes.Count && found < 0; i++)
                if (nodes[i].Name == key) found = i;
            TreeNode node = found < 0 ? new TreeNode() : nodes[found];
            bool added = found < 0;
            if (found != at)
            {
                if (!added) nodes.RemoveAt(found);
                nodes.Insert(at, node);
            }
            node.Name = key;
            if (node.Text != text) node.Text = text;
            node.Tag = item;
            if (added && expand && node.Parent != null) node.Parent.Expand();
            at++;
            return node;
        }

        static void Trim(TreeNodeCollection nodes, int keep)
        {
            while (nodes.Count > keep) nodes.RemoveAt(nodes.Count - 1);
        }

        /// <summary>Region, category, server, its sub-categories, then voice channels; live rooms outside the tree come last.</summary>
        void ShowTree(Dictionary<string, object> state, out int servers, out int channels)
        {
            Dictionary<string, Dictionary<string, object>> live = new Dictionary<string, Dictionary<string, object>>(StringComparer.OrdinalIgnoreCase);
            foreach (Dictionary<string, object> r in Records(state, "rooms")) live[Str(r, "name")] = r;
            HashSet<string> shown = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            treeDeletes.Clear();
            hubLobbies.Clear();
            List<Dictionary<string, object>> tree = Records(state, "servers");
            servers = tree.Count;
            channels = tree.Sum(s => Records(s, "subChannels").Count);

            bool first = treeChannels.Nodes.Count == 0;
            filling = true;
            treeChannels.BeginUpdate();
            int r0 = 0;
            foreach (string region in new string[] { "AU/NZ", "US/NA", "UK", "EU", "Global" })
            {
                List<Dictionary<string, object>> inRegion = tree.Where(s => Str(s, "region") == region).ToList();
                TreeNode regionNode = Node(treeChannels.Nodes, ref r0, "r:" + region, region + Online(inRegion),
                    new TreeItem { Kind = "region", Region = region }, false);
                int c0 = 0;
                foreach (string category in Categories)
                {
                    List<Dictionary<string, object>> inCategory = inRegion.Where(s => Str(s, "category") == category).ToList();
                    TreeNode categoryNode = Node(regionNode.Nodes, ref c0, "c:" + category, category + Online(inCategory),
                        new TreeItem { Kind = "category", Region = region, Category = category }, false);
                    ShowServers(categoryNode, region, category, inCategory, live, shown);
                }
                Trim(regionNode.Nodes, c0);
                if (first && region == "AU/NZ") regionNode.Expand();
            }
            List<Dictionary<string, object>> others = live.Values.Where(r => !shown.Contains(Str(r, "name")))
                .OrderBy(r => Str(r, "name")).ToList();
            if (others.Count > 0)
            {
                TreeNode other = Node(treeChannels.Nodes, ref r0, "other", "Other live rooms", new TreeItem { Kind = "other" }, false);
                int o0 = 0;
                foreach (Dictionary<string, object> r in others)
                {
                    string room = Str(r, "name");
                    string people = People(r);
                    Node(other.Nodes, ref o0, "o:" + room, room + "   " + (Flag(r, "permanent") ? "Permanent" : "Temporary") +
                        "  |  " + Num(r, "numParticipants") + " online" + (people.Length > 0 ? ": " + people : ""),
                        new TreeItem { Kind = "channel", Room = room }, true);
                }
                Trim(other.Nodes, o0);
                channels += others.Count;
            }
            Trim(treeChannels.Nodes, r0);
            treeChannels.EndUpdate();
            filling = false;
        }

        static string Online(IEnumerable<Dictionary<string, object>> servers)
        {
            long n = servers.Sum(s => Records(s, "subChannels").Sum(c => Num(c, "activeCount")));
            return n > 0 ? "   (" + n + " online)" : "";
        }

        static bool StartsWith(string[] path, string[] prefix)
        {
            return path.Length >= prefix.Length && !prefix.Where((p, i) => !string.Equals(p, path[i], StringComparison.OrdinalIgnoreCase)).Any();
        }

        /// <summary>The servers of one category, landing hubs first.</summary>
        void ShowServers(TreeNode parent, string region, string category, List<Dictionary<string, object>> servers,
            Dictionary<string, Dictionary<string, object>> live, HashSet<string> shown)
        {
            int at = 0;
            foreach (Dictionary<string, object> s in servers.OrderBy(s => Flag(s, "isLandingHub") ? 0 : 1).ThenBy(s => Str(s, "name")).ToList())
            {
                bool hub = Flag(s, "isLandingHub");
                string pin = Str(s, "pin");
                string owner = Str(s, "createdBy");
                string id = Str(s, "id");
                string title = (hub ? "Landing Hub: " : "Server: ") + Str(s, "name") + "   [" +
                    (Str(s, "visibility") == "unlisted" ? "Unlisted" : "Listed") + "]" +
                    "  |  " + (pin.Length > 0 ? "PIN " + pin : "Open") +
                    "  |  Owner " + (owner.Length > 0 ? owner : "-") +
                    "  |  " + Records(s, "subChannels").Sum(c => Num(c, "activeCount")) + " online";
                TreeItem item = new TreeItem { Kind = "server", Region = region, Category = category,
                    ServerId = id, ServerName = Str(s, "name"), DeletePath = hub ? null : "/admin/api/servers/" + Esc(id) };
                TreeNode node = Node(parent.Nodes, ref at, "s:" + id, title, item, !hub);
                ShowFolder(node, s, item, new string[0], live, shown);
            }
            Trim(parent.Nodes, at);
        }

        /// <summary>Fills a server (empty path) or sub-category node: sub-categories first, then its voice channels.</summary>
        void ShowFolder(TreeNode parent, Dictionary<string, object> s, TreeItem server, string[] path,
            Dictionary<string, Dictionary<string, object>> live, HashSet<string> shown)
        {
            bool hub = Flag(s, "isLandingHub");
            string deleteServer = "/admin/api/servers/" + Esc(server.ServerId);
            int at = 0;
            foreach (Dictionary<string, object> folder in Records(s, "folders")
                .Where(f => Strings(f, "path").Length == path.Length + 1 && StartsWith(Strings(f, "path"), path))
                .OrderBy(f => Strings(f, "path").Last(), StringComparer.OrdinalIgnoreCase).ToList())
            {
                string[] child = Strings(folder, "path");
                long online = Records(s, "subChannels").Where(c => StartsWith(Strings(c, "folderPath"), child)).Sum(c => Num(c, "activeCount"));
                TreeItem item = new TreeItem { Kind = "folder", Region = server.Region, Category = server.Category, Path = child,
                    ServerId = server.ServerId, ServerName = server.ServerName,
                    DeletePath = deleteServer + "/folders/" + Esc(Str(folder, "id")) };
                TreeNode node = Node(parent.Nodes, ref at, "f:" + Str(folder, "id"),
                    "[" + child.Last() + "]" + (online > 0 ? "   (" + online + " online)" : ""), item, true);
                ShowFolder(node, s, server, child, live, shown);
            }
            foreach (Dictionary<string, object> sub in Records(s, "subChannels"))
            {
                string[] folderPath = Strings(sub, "folderPath");
                if (folderPath.Length != path.Length || !StartsWith(folderPath, path)) continue;
                string room = Str(sub, "roomKey");
                bool main = Str(sub, "name") == (hub ? "Lobby" : "Main");
                string delete = main ? (hub ? null : deleteServer) : deleteServer + "/subchannels/" + Esc(Str(sub, "id"));
                if (hub && main) hubLobbies.Add(room.ToLowerInvariant());
                shown.Add(room);
                if (delete != null) treeDeletes[room.ToLowerInvariant()] = delete;
                Dictionary<string, object> r;
                live.TryGetValue(room, out r);
                string people = People(r);
                Node(parent.Nodes, ref at, "ch:" + Str(sub, "id"), "# " + Str(sub, "name") + "   " + Num(sub, "activeCount") + " online" +
                    (people.Length > 0 ? ": " + people : "") + "  |  " + PruneText(sub),
                    new TreeItem { Kind = "channel", Region = server.Region, Category = server.Category, Path = path,
                        ServerId = server.ServerId, ServerName = server.ServerName, Room = room, DeletePath = delete },
                    hub ? people.Length > 0 : true);
            }
            Trim(parent.Nodes, at);
        }

        TreeItem Selected()
        {
            return treeChannels.SelectedNode == null ? null : treeChannels.SelectedNode.Tag as TreeItem;
        }

        void TreeSelected()
        {
            TreeItem item = Selected();
            if (filling || item == null) return;
            txtChan.Text = item.Room ?? "";
            txtPin.Text = "";
            UpdateActions();
        }

        void ShowUsers()
        {
            string find = txtSearch.Text.Trim();
            List<string[]> rows = users
                .Where(u => find.Length == 0 || new string[] { Str(u, "accountId"), Str(u, "username"), Str(u, "callsign"), PlanLabel(Str(u, "planType")) }
                    .Concat(DeviceIds(u))
                    .Any(s => s.IndexOf(find, StringComparison.OrdinalIgnoreCase) >= 0))
                .Select(u =>
                {
                    string name = Str(u, "username");
                    string id = Str(u, "accountId");
                    string callsign = Str(u, "callsign");
                    string[] devices = DeviceIds(u);
                    return new string[] { name, id.Length > 0 ? id : "-", devices.Length > 0 ? string.Join("\n", devices) : "-",
                        callsign.Length > 0 ? callsign : name,
                        PlanLabel(Str(u, "planType")), Seats(u), Expiry(u), Escrow(u), Quota(u) };
                }).ToList();
            Fill(gridUsers, rows);
            userCount.Text = rows.Count + " of " + users.Count + " users";
            SelectUser(SelectedKey(gridUsers));
        }

        void ShowAudit()
        {
            string find = txtAuditSearch.Text.Trim();
            List<string[]> rows = audit.Select(e =>
                {
                    string what = Str(e, "transition").Length > 0 ? Str(e, "transition") : Str(e, "plan");
                    string[] cells = { DateAndTime(Num(e, "at")), Str(e, "action"), Str(e, "accountId"), Str(e, "callsign"),
                        what, Str(e, "voucher"), Str(e, "source"), Str(e, "seats") };
                    // The first element is the row key.
                    return new string[] { string.Join("|", new string[] { Str(e, "at"), Str(e, "action"), Str(e, "accountId"), Str(e, "voucher") }) }
                        .Concat(cells).ToArray();
                })
                .Where(r => find.Length == 0 || r.Skip(1).Any(s => s.IndexOf(find, StringComparison.OrdinalIgnoreCase) >= 0))
                .ToList();
            Fill(gridAudit, rows);
            auditCount.Text = auditError.Length > 0 ? auditError : rows.Count + " of " + audit.Count + " events (newest first)";
            auditCount.ForeColor = auditError.Length > 0 ? Color.Orange : Theme.Muted;
        }

        void ClearData()
        {
            if (treeChannels == null) return;
            users = new List<Dictionary<string, object>>();
            audit = new List<Dictionary<string, object>>();
            auditError = "";
            auditCount.Text = "";
            filling = true;
            foreach (DataGridView grid in new DataGridView[] { gridUsers, gridVouchers, gridRevoked, gridAudit }) grid.Rows.Clear();
            treeChannels.Nodes.Clear();
            filling = false;
            userCount.Text = "";
            lblRooms.Text = "";
            txtCodes.Text = "";
            treeDeletes.Clear();
            hubLobbies.Clear();
            retentionEdited = false;
            SelectUser(null);
        }

        Dictionary<string, object> User()
        {
            return selectedUser == null ? null : users.FirstOrDefault(u => Str(u, "username") == selectedUser);
        }

        void SelectUser(string name)
        {
            // Only a change of selection touches the form, so a refresh never erases what is being typed.
            if (name != selectedUser)
            {
                if (name != null) { txtUser.Text = name; txtPass.Text = ""; }
                else if (txtUser.Text == selectedUser) txtUser.Text = "";
                selectedUser = name;
            }
            Dictionary<string, object> u = User();
            if (u == null)
            {
                insName.Text = "No user selected";
                insInfo.Text = "Select a row to manage that account.";
                lblSeats.Text = "-";
                txtEscrow.Text = "";
                txtDevices.Text = "";
            }
            else
            {
                string id = Str(u, "accountId");
                insName.Text = Str(u, "callsign").Length > 0 ? Str(u, "callsign") : name;
                insInfo.Text = string.Join(Environment.NewLine, new string[] {
                    "Username:  " + name,
                    "Plan:  " + PlanLabel(Str(u, "planType")) + "   |   Expiry: " + Expiry(u),
                    "Devices:  " + Seats(u) + "   |   WAN today: " + Quota(u),
                    // Last, so that the bound device IDs sit directly under it.
                    "Account:  " + (id.Length > 0 ? id : "not signed in yet") + (Flag(u, "online") ? "   (online)" : "") });
                string devices = DeviceDetails(u);
                if (txtDevices.Text != devices) txtDevices.Text = devices;
                lblSeats.Text = Num(u, "maxDevices").ToString();
                string escrow = Flag(u, "escrowReleased") ? Str(u, "escrowKey") : "";
                if (txtEscrow.Text != escrow) txtEscrow.Text = escrow;
            }
            UpdateActions();
        }

        void UpdateActions()
        {
            if (btnUnrevoke == null) return;
            bool ready = live && !busy;
            Dictionary<string, object> u = User();
            bool any = ready && u != null;
            string plan = u == null ? "" : Str(u, "planType");
            bool account = any && Str(u, "accountId").Length > 0;
            long seats = u == null ? 0 : Num(u, "maxDevices");
            btnFree.Enabled = any && plan != "FREE";
            btnPro.Enabled = any && plan != "MONTHLY";
            btnLifetime.Enabled = any && plan != "LIFETIME";
            btnSeatDown.Enabled = any && plan != "FREE" && seats > 1;
            btnSeatUp.Enabled = any && plan != "FREE" && seats < 8;
            btnEscrow.Enabled = any && plan == "LIFETIME" && !Flag(u, "escrowReleased");
            btnCopyEscrow.Enabled = txtEscrow.Text.Length > 0;
            btnCopyDevices.Enabled = u != null && DeviceIds(u).Length > 0;
            btnExtend.Enabled = account && plan != "LIFETIME";
            btnQuota.Enabled = any;
            btnDevices.Enabled = account;
            btnDelete.Enabled = any;
            btnSaveUser.Enabled = btnGenerate.Enabled = btnSaveChannel.Enabled = btnSaveRetention.Enabled = ready;
            string channel = txtChan.Text.Trim();
            btnCloseRoom.Enabled = ready && channel.Length > 0;
            TreeItem item = Selected();
            btnDeleteChannel.Enabled = ready && (item != null && item.DeletePath != null
                || channel.Length > 0 && !hubLobbies.Contains(channel.ToLowerInvariant()) && (item == null || item.Room != channel));
            btnUnrevoke.Enabled = ready && SelectedKey(gridRevoked) != null;
            btnNewServer.Enabled = ready;
            bool inServer = item != null && item.ServerId != null;
            btnNewSub.Enabled = ready && inServer;
            btnNewFolder.Enabled = ready && inServer && item.Path.Length < MaxSubCategoryDepth;
            lblTarget.Text = !inServer ? "Select a server (or something inside it) to add sub-categories and voice channels."
                : "Selected: " + PlaceOf(item) + (item.Path.Length >= MaxSubCategoryDepth ? "   (deepest sub-category level)" : "");
        }

        static string PlaceOf(TreeItem item)
        {
            return string.Join(" > ", new string[] { item.ServerName }.Concat(item.Path).ToArray());
        }

        // ---------- Actions ----------

        static string Esc(string segment) { return Uri.EscapeDataString(segment); }

        /// <summary>Names the server in every question, so a remote change is never mistaken for a local one.</summary>
        bool ConfirmOnServer(string question)
        {
            return live && Confirm(question + Environment.NewLine + Environment.NewLine + "Server: " + url);
        }

        void UserAction(string method, string action, string what, string question)
        {
            string name = selectedUser;
            if (name == null || (question != null && !ConfirmOnServer(string.Format(question, name)))) return;
            Edit(method, "/admin/api/users/" + Esc(name) + action, null, what + " for " + name, null);
        }

        void SetTier(string plan)
        {
            Dictionary<string, object> u = User();
            if (u == null) return;
            string name = selectedUser;
            string current = Str(u, "planType");
            bool downgrade = plan == "FREE" || (plan == "MONTHLY" && current == "LIFETIME");
            if (downgrade && !ConfirmOnServer("Downgrade " + name + " to " + PlanLabel(plan) + "? The account goes on the signed revocation list.")) return;
            Dictionary<string, object> body = new Dictionary<string, object>();
            body["planType"] = plan;
            Edit("POST", "/admin/api/users/" + Esc(name) + "/tier", body, "Set " + name + " to " + PlanLabel(plan), null);
        }

        void ChangeSeats(int step)
        {
            Dictionary<string, object> u = User();
            if (u == null) return;
            long seats = Math.Max(1, Math.Min(8, Num(u, "maxDevices") + step));
            Dictionary<string, object> body = new Dictionary<string, object>();
            body["seats"] = seats;
            Edit("POST", "/admin/api/users/" + Esc(selectedUser) + "/seats", body, "Set " + selectedUser + " to " + seats + " seat(s)", null);
        }

        void SaveUser()
        {
            string name = txtUser.Text.Trim();
            string password = txtPass.Text.Trim();
            if (name.Length == 0 || password.Length == 0) { Warn("Enter a username and a password / new PIN."); return; }
            if (users.Any(u => string.Equals(Str(u, "username"), name, StringComparison.OrdinalIgnoreCase)) &&
                !ConfirmOnServer(name + " already exists. Replace its password / PIN?")) return;
            Dictionary<string, object> body = new Dictionary<string, object>();
            body["username"] = name;
            body["password"] = password;
            Edit("POST", "/admin/api/users", body, "Save user " + name, delegate { txtPass.Text = ""; });
        }

        void Generate()
        {
            Dictionary<string, object> body = new Dictionary<string, object>();
            body["plan"] = cmbPlan.SelectedIndex == 0 ? "MONTHLY" : "LIFETIME";
            body["count"] = (int)numCodes.Value;
            Edit("POST", "/admin/api/vouchers", body, "Generate " + numCodes.Value + " " + cmbPlan.Text + " voucher(s)",
                delegate(Dictionary<string, object> reply)
                {
                    string[] codes = ((ArrayList)reply["codes"]).Cast<object>().Select(o => Convert.ToString(o)).ToArray();
                    txtCodes.Text = string.Join(Environment.NewLine, codes);
                    CopyText(txtCodes.Text, codes.Length + " new code(s) copied to the clipboard.");
                });
        }

        void SaveChannel()
        {
            string name = txtChan.Text.Trim();
            if (name.Length == 0) { Warn("Enter a channel name."); return; }
            Dictionary<string, object> body = new Dictionary<string, object>();
            body["name"] = name;
            body["pin"] = txtPin.Text.Trim();
            Edit("POST", "/admin/api/channels", body, "Save channel " + name, delegate { txtPin.Text = ""; });
        }

        /// <summary>A modal form of labelled rows. True if confirmed.</summary>
        bool Ask(string title, string confirm, params object[] rows)
        {
            using (Form f = new Form())
            {
                f.AutoScaleDimensions = new SizeF(96F, 96F);
                f.AutoScaleMode = AutoScaleMode.Dpi;
                f.Text = title;
                f.Font = Font;
                f.BackColor = Theme.Surface;
                f.ForeColor = Theme.Text;
                f.FormBorderStyle = FormBorderStyle.FixedDialog;
                f.MaximizeBox = f.MinimizeBox = false;
                f.ShowInTaskbar = false;
                f.StartPosition = FormStartPosition.CenterParent;
                f.AutoSize = true;
                f.AutoSizeMode = AutoSizeMode.GrowAndShrink;
                Theme.DarkTitleBar(f);

                FlowLayoutPanel body = new FlowLayoutPanel();
                body.FlowDirection = FlowDirection.TopDown;
                body.WrapContents = false;
                body.AutoSize = true;
                body.AutoSizeMode = AutoSizeMode.GrowAndShrink;
                body.Padding = new Padding(16);
                // Rows are pairs: a label, then its control or a read-only text.
                for (int i = 0; i + 1 < rows.Length; i += 2)
                {
                    body.Controls.Add(Theme.Label((string)rows[i], Theme.Muted));
                    Control c = rows[i + 1] as Control;
                    if (c == null)
                    {
                        c = Theme.Label((string)rows[i + 1], Theme.Text);
                        c.MaximumSize = new Size(380, 0);
                    }
                    body.Controls.Add(c);
                }
                Button ok = Theme.Button(confirm, Theme.Green, null);
                Button cancel = Theme.Button("Cancel", Theme.Border, null);
                ok.DialogResult = DialogResult.OK;
                cancel.DialogResult = DialogResult.Cancel;
                FlowLayoutPanel buttons = Theme.Row(ok, cancel);
                buttons.Dock = DockStyle.None;
                buttons.Margin = new Padding(0, 12, 0, 0);
                body.Controls.Add(buttons);
                f.Controls.Add(body);
                f.AcceptButton = ok;
                f.CancelButton = cancel;
                return f.ShowDialog(this) == DialogResult.OK;
            }
        }

        void NewServer()
        {
            TreeItem item = Selected();
            ComboBox region = Choice(260, "AU/NZ", "US/NA", "UK", "EU", "Global");
            ComboBox category = Choice(260, Categories);
            ComboBox visibility = Choice(260, "Listed", "Unlisted");
            if (item != null && item.Region != null) region.SelectedItem = item.Region;
            if (item != null && item.Category != null) category.SelectedItem = item.Category;
            TextBox name = Theme.TextBox(260), pin = Theme.TextBox(80), owner = Theme.TextBox(260);
            pin.MaxLength = 4;
            if (!Ask("[1] New Server", "Create Server", "Region", region, "Category (fixed)", category, "Server name", name,
                "Visibility", visibility, "4-digit PIN (optional)", pin, "Owner username (optional)", owner)) return;
            if (name.Text.Trim().Length == 0) { Warn("Enter a name for the new server."); return; }
            Dictionary<string, object> body = new Dictionary<string, object>();
            body["name"] = name.Text.Trim();
            body["region"] = region.Text;
            body["category"] = category.Text;
            body["visibility"] = visibility.Text.ToLowerInvariant();
            body["pin"] = pin.Text.Trim();
            body["owner"] = owner.Text.Trim();
            Edit("POST", "/admin/api/servers", body, "Create server " + name.Text.Trim(), null);
        }

        void NewSubCategory()
        {
            TreeItem item = Selected();
            if (item == null || item.ServerId == null) { Warn("Select a server in the tree first."); return; }
            if (item.Path.Length >= MaxSubCategoryDepth) { Warn("Sub-categories go " + MaxSubCategoryDepth + " levels deep at most."); return; }
            TextBox name = Theme.TextBox(260);
            name.MaxLength = 24;
            if (!Ask("[2] New Sub-Category (Inside Server)", "Create Sub-Category", "Server", item.ServerName,
                "Parent sub-category", item.Path.Length > 0 ? string.Join(" > ", item.Path) : "(server root)",
                "New sub-category name (level " + (item.Path.Length + 1) + " of " + MaxSubCategoryDepth + ")", name)) return;
            if (name.Text.Trim().Length == 0) { Warn("Enter a name for the new sub-category."); return; }
            Dictionary<string, object> body = new Dictionary<string, object>();
            body["name"] = name.Text.Trim();
            body["parentPath"] = item.Path;
            Edit("POST", "/admin/api/servers/" + Esc(item.ServerId) + "/folders", body,
                "Add sub-category " + name.Text.Trim() + " in " + PlaceOf(item), null);
        }

        void NewSubChannel()
        {
            TreeItem item = Selected();
            if (item == null || item.ServerId == null) { Warn("Select a server in the tree first."); return; }
            TextBox name = Theme.TextBox(260);
            name.MaxLength = 24;
            if (!Ask("[3] New Voice Channel (Inside Server / Sub-Category)", "Create Voice Channel", "Server", item.ServerName,
                "Sub-category", item.Path.Length > 0 ? string.Join(" > ", item.Path) : "(server root)",
                "Voice channel name", name)) return;
            if (name.Text.Trim().Length == 0) { Warn("Enter a name for the new voice channel."); return; }
            Dictionary<string, object> body = new Dictionary<string, object>();
            body["name"] = name.Text.Trim();
            body["folderPath"] = item.Path;
            Edit("POST", "/admin/api/servers/" + Esc(item.ServerId) + "/subchannels", body,
                "Add voice channel " + name.Text.Trim() + " to " + PlaceOf(item), null);
        }

        void DeleteChannel()
        {
            TreeItem item = Selected();
            if (item != null && item.Kind == "folder")
            {
                if (!ConfirmOnServer("Delete the sub-category '" + PlaceOf(item) + "' and the empty ones under it?")) return;
                Edit("DELETE", item.DeletePath, null, "Delete " + PlaceOf(item), null);
                return;
            }
            string name = txtChan.Text.Trim();
            string path;
            if (item != null && item.DeletePath != null && (item.Room ?? "") == name)
            {
                path = item.DeletePath;
                if (name.Length == 0) name = item.ServerName;
            }
            else if (!treeDeletes.TryGetValue(name.ToLowerInvariant(), out path)) path = "/admin/api/channels/" + Esc(name);
            bool wholeServer = path.StartsWith("/admin/api/servers/") && !path.Contains("/subchannels/");
            if (!ConfirmOnServer("Delete '" + name + "'" + (wholeServer ? " and everything inside it?" : "?"))) return;
            Edit("DELETE", path, null, "Delete " + name, null);
        }

        void SaveRetention()
        {
            Dictionary<string, object> body = new Dictionary<string, object>();
            body["emptyRetentionHours"] = (int)numRetention.Value;
            Edit("POST", "/admin/api/config", body, "Set empty channel retention to " + numRetention.Value + " h",
                delegate { retentionEdited = false; });
        }

        void CloseRoom()
        {
            string name = txtChan.Text.Trim();
            if (!ConfirmOnServer("Disconnect everyone in '" + name + "'?")) return;
            Edit("POST", "/admin/api/rooms/" + Esc(name) + "/close", null, "Reset room " + name, null);
        }

        void RemoveRevoked(string id)
        {
            if (id == null || busy) return;
            if (!ConfirmOnServer("Remove " + id + " from the revocation list? Phones that have not heard it keep their key.")) return;
            Edit("DELETE", "/admin/api/revocations/" + Esc(id), null, "Remove " + id + " from the revocation list", null);
        }

        void RevokeVoucher(string code)
        {
            if (busy) return;
            if (live && !ConfirmOnServer("Revoke voucher " + code + "? It can never be redeemed. This cannot be undone.")) return;
            string ending = code.Substring(Math.Max(0, code.Length - 4));
            Edit("DELETE", "/admin/api/vouchers/" + Esc(code), null, "Revoke voucher ending " + ending,
                delegate { txtCodes.Lines = txtCodes.Lines.Where(l => l != code).ToArray(); });
        }

        void CopyDevices()
        {
            Dictionary<string, object> u = User();
            if (u == null) return;
            CopyText(string.Join(Environment.NewLine, DeviceIds(u)), "Device ID(s) of " + selectedUser + " copied to the clipboard.");
        }

        void CopyText(string text, string note)
        {
            if (string.IsNullOrEmpty(text)) return;
            try { Clipboard.SetText(text); AppendLog("SYSTEM", note); }
            catch (Exception ex) { AppendLog("SYSTEM", "ERROR: could not copy: " + ex.Message); }
        }

        void OpenStatusPage()
        {
            Uri uri = ParseTarget(cmbTarget.Text);
            if (uri == null) return;
            string address = BaseUrl(uri) + "/admin";
            try { Process.Start(address); }
            catch (Exception ex) { AppendLog("SYSTEM", "ERROR: could not open " + address + ": " + ex.Message); }
        }

        void Warn(string message)
        {
            MessageBox.Show(this, message, Text, MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }

        bool Confirm(string message)
        {
            return MessageBox.Show(this, message, Text, MessageBoxButtons.YesNo, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2) == DialogResult.Yes;
        }

        // ---------- Logs ----------

        static readonly Regex Ansi = new Regex(@"\x1B\[[0-9;]*[A-Za-z]");
        // LiveKit is very chatty; only these lines are shown unless "Show Raw Logs" is ticked.
        static readonly Regex Notable = new Regex("joined|left|disconnect|closing|room_started|room_finished|created|deleted|closed|error|fail|invalid|denied|eaddrinuse|listening on|starting", RegexOptions.IgnoreCase);
        static readonly Regex Problem = new Regex("error|fail|eaddrinuse|denied", RegexOptions.IgnoreCase);

        void AppendLog(string source, string line)
        {
            if (logs == null || logs.IsDisposed) return;
            line = Ansi.Replace(line, "");
            if (line.Trim().Length == 0) return;
            // The status bar shows the manager's own messages on every tab.
            if (source == "SYSTEM")
            {
                status.Text = line;
                status.ForeColor = Problem.IsMatch(line) ? Color.Tomato : Theme.Muted;
            }
            bool ownMessage = line.StartsWith("Start") || line.StartsWith("Stop") || line.StartsWith("Restart") || line.StartsWith("Port ");
            if (source == "LIVEKIT" && !chkVerbose.Checked && !ownMessage && !Notable.IsMatch(line)) return;
            if (logs.TextLength > 400000)
            {
                logs.Select(0, 200000);
                logs.ReadOnly = false;
                logs.SelectedText = "";
                logs.ReadOnly = true;
            }
            logs.SelectionStart = logs.TextLength;
            logs.SelectionLength = 0;
            logs.SelectionColor = Problem.IsMatch(line) ? Color.Tomato
                : source == "LIVEKIT" ? Color.SkyBlue : source == "SERVER" ? Color.PaleGreen : Theme.Text;
            logs.AppendText(DateTime.Now.ToString("HH:mm:ss") + " [" + source + "] " + line + Environment.NewLine);
            logs.SelectionStart = logs.TextLength;
            logs.ScrollToCaret();
        }

        static string LanIps()
        {
            try
            {
                string[] ips = NetworkInterface.GetAllNetworkInterfaces()
                    .Where(n => n.OperationalStatus == OperationalStatus.Up && n.NetworkInterfaceType != NetworkInterfaceType.Loopback)
                    .SelectMany(n => n.GetIPProperties().UnicastAddresses)
                    .Where(a => a.Address.AddressFamily == AddressFamily.InterNetwork && !a.Address.ToString().StartsWith("169.254."))
                    .Select(a => a.Address.ToString()).ToArray();
                if (ips.Length > 0) return string.Join(" / ", ips);
            }
            catch (Exception) { }
            return "127.0.0.1";
        }

        // ---------- UI ----------

        int Px(int value)
        {
            using (Graphics g = CreateGraphics()) return (int)Math.Round(value * g.DpiX / 96f);
        }

        /// <summary>Columns are "Title:weight"; a title ending in * is a button column.</summary>
        DataGridView MakeGrid(params string[] columns)
        {
            DataGridView g = new DataGridView();
            typeof(Control).GetProperty("DoubleBuffered", BindingFlags.NonPublic | BindingFlags.Instance).SetValue(g, true, null);
            g.Dock = DockStyle.Fill;
            g.BackgroundColor = Theme.Surface;
            g.GridColor = Theme.Border;
            g.BorderStyle = BorderStyle.None;
            g.CellBorderStyle = DataGridViewCellBorderStyle.SingleHorizontal;
            g.ColumnHeadersBorderStyle = DataGridViewHeaderBorderStyle.None;
            g.EnableHeadersVisualStyles = false;
            g.RowHeadersVisible = false;
            g.AllowUserToAddRows = g.AllowUserToDeleteRows = g.AllowUserToResizeRows = false;
            g.ReadOnly = true;
            g.MultiSelect = false;
            g.SelectionMode = DataGridViewSelectionMode.FullRowSelect;
            g.AutoSizeColumnsMode = DataGridViewAutoSizeColumnsMode.Fill;
            g.RowTemplate.Height = Px(34);
            g.ColumnHeadersHeight = Px(36);
            g.ColumnHeadersHeightSizeMode = DataGridViewColumnHeadersHeightSizeMode.DisableResizing;
            g.DefaultCellStyle.BackColor = Theme.Surface;
            g.DefaultCellStyle.ForeColor = Theme.Text;
            g.DefaultCellStyle.SelectionBackColor = Theme.Selection;
            g.DefaultCellStyle.SelectionForeColor = Theme.Text;
            g.DefaultCellStyle.Padding = new Padding(Px(4), 0, Px(4), 0);
            g.ColumnHeadersDefaultCellStyle.BackColor = Theme.Window;
            g.ColumnHeadersDefaultCellStyle.ForeColor = Theme.Muted;
            g.ColumnHeadersDefaultCellStyle.SelectionBackColor = Theme.Window;
            g.ColumnHeadersDefaultCellStyle.Padding = new Padding(Px(4), 0, Px(4), 0);
            foreach (string spec in columns)
            {
                string[] parts = spec.Split(':');
                DataGridViewColumn column;
                if (parts[0].EndsWith("*"))
                {
                    DataGridViewButtonColumn button = new DataGridViewButtonColumn();
                    button.FlatStyle = FlatStyle.Flat;
                    button.DefaultCellStyle.BackColor = button.DefaultCellStyle.SelectionBackColor = Theme.Border;
                    column = button;
                }
                else column = new DataGridViewTextBoxColumn();
                column.HeaderText = parts[0].TrimEnd('*');
                column.FillWeight = int.Parse(parts[1]);
                column.MinimumWidth = Px(50);
                column.SortMode = DataGridViewColumnSortMode.NotSortable;
                g.Columns.Add(column);
            }
            Theme.DarkScrollbars(g);
            return g;
        }

        Control ConnectionBar()
        {
            cmbTarget = new ComboBox();
            cmbTarget.Width = 270;
            cmbTarget.FlatStyle = FlatStyle.Flat;
            cmbTarget.BackColor = Theme.Window;
            cmbTarget.ForeColor = Theme.Text;
            cmbTarget.Margin = new Padding(0, 5, 16, 8);
            cmbTarget.Items.AddRange(new object[] { RemotePreset, LocalPreset });

            txtKey = Theme.TextBox(210);
            txtKey.UseSystemPasswordChar = true;
            txtKey.Margin = new Padding(0, 5, 6, 8);
            btnShow = Theme.Button("Show", Theme.Border, delegate
            {
                txtKey.UseSystemPasswordChar = !txtKey.UseSystemPasswordChar;
                btnShow.Text = txtKey.UseSystemPasswordChar ? "Show" : "Hide";
            });

            badge = Theme.Label("", Color.White);
            badge.Padding = new Padding(10, 6, 10, 6);
            badge.Margin = new Padding(8, 1, 0, 8);

            FlowLayoutPanel row = Theme.Row(
                Theme.Label("Target", Theme.Muted), cmbTarget,
                Theme.Label("Admin Key", Theme.Muted), txtKey, btnShow,
                Theme.Button("Connect / Refresh", Theme.Blue, delegate { Connect(true); }),
                Theme.Button("Status Page", Theme.Border, OpenStatusPage),
                badge);
            row.BackColor = Theme.Surface;
            row.Padding = new Padding(16, 12, 16, 4);

            cmbTarget.TextChanged += delegate { if (config != null) TargetChanged(); };
            txtKey.KeyDown += delegate(object s, KeyEventArgs e)
            {
                if (e.KeyCode != Keys.Enter) return;
                e.SuppressKeyPress = true;
                Connect(true);
            };
            return row;
        }

        Control UsersTab()
        {
            gridUsers = MakeGrid("Account ID:85", "Device ID(s):170", "Callsign:100", "Tier:90", "Seats (X/Y):60", "Expiry / Perpetual:90", "Escrow:70", "Quota:100");
            // One device ID per line.
            gridUsers.Columns[1].DefaultCellStyle.WrapMode = DataGridViewTriState.True;
            gridUsers.AutoSizeRowsMode = DataGridViewAutoSizeRowsMode.AllCells;
            gridUsers.Columns[1].MinimumWidth = Px(175);
            txtSearch = Theme.TextBox(280);
            userCount = Theme.Label("", Theme.Muted);
            Panel list = Theme.Card(gridUsers, Theme.Row(Theme.Label("Search", Theme.Muted), txtSearch, userCount));
            txtSearch.TextChanged += delegate { ShowUsers(); };
            gridUsers.SelectionChanged += delegate { if (!filling) SelectUser(SelectedKey(gridUsers)); };

            insName = Theme.Heading("");
            insName.Font = new Font("Segoe UI Semibold", 14F);
            insName.MaximumSize = new Size(340, 0);
            insInfo = Theme.Label("", Theme.Muted);
            insInfo.MaximumSize = new Size(340, 0);

            btnFree = Theme.Button("T1 FREE", Theme.Red, delegate { SetTier("FREE"); });
            btnPro = Theme.Button("T2 PRO", Theme.Blue, delegate { SetTier("MONTHLY"); });
            btnLifetime = Theme.Button("T3 LIFETIME", Theme.Green, delegate { SetTier("LIFETIME"); });
            btnSeatDown = Theme.Button("-", Theme.Border, delegate { ChangeSeats(-1); });
            btnSeatUp = Theme.Button("+", Theme.Border, delegate { ChangeSeats(1); });
            btnSeatDown.MinimumSize = btnSeatUp.MinimumSize = new Size(40, 34);
            lblSeats = Theme.Heading("-");
            lblSeats.Margin = new Padding(4, 7, 12, 8);

            btnEscrow = Theme.Button("Approve Escrow", Theme.Amber, delegate { UserAction("POST", "/approve-escrow", "Approve escrow", "Release the Perpetual Escrow Key of {0}? It works offline forever."); });
            btnCopyEscrow = Theme.Button("Copy Key", Theme.Border, delegate { CopyText(txtEscrow.Text, "Escrow key of " + selectedUser + " copied to the clipboard."); });
            txtEscrow = Theme.TextBox(340);
            txtEscrow.ReadOnly = true;
            txtEscrow.Multiline = true;
            txtEscrow.WordWrap = true;
            txtEscrow.Height = 58;
            txtEscrow.Font = new Font("Consolas", 8.5F);
            txtEscrow.TextChanged += delegate { UpdateActions(); };

            txtDevices = Theme.TextBox(340);
            txtDevices.ReadOnly = true;
            txtDevices.Multiline = true;
            txtDevices.ScrollBars = ScrollBars.Vertical;
            txtDevices.Height = 96;
            txtDevices.Font = new Font("Consolas", 8.5F);
            Theme.DarkScrollbars(txtDevices);
            btnCopyDevices = Theme.Button("Copy Device ID(s)", Theme.Border, CopyDevices);

            btnExtend = Theme.Button("+30d", Theme.Blue, delegate { UserAction("POST", "/extend", "Add 30 days", null); });
            btnQuota = Theme.Button("Reset Quota", Theme.Border, delegate { UserAction("POST", "/wan-reset", "Reset quota", null); });
            btnDevices = Theme.Button("Clear Devices", Theme.Border, delegate { UserAction("POST", "/clear-devices", "Clear devices", "Sign out every device of {0}?"); });
            btnDelete = Theme.Button("Delete User", Theme.Red, delegate { UserAction("DELETE", "", "Delete user", "Delete {0}? This cannot be undone."); });

            txtUser = Theme.TextBox(340);
            txtPass = Theme.TextBox(340);
            txtPass.UseSystemPasswordChar = true;
            btnSaveUser = Theme.Button("Add / Update User", Theme.Green, SaveUser);

            FlowLayoutPanel inspector = new FlowLayoutPanel();
            inspector.Dock = DockStyle.Fill;
            inspector.FlowDirection = FlowDirection.TopDown;
            inspector.WrapContents = false;
            inspector.AutoScroll = true;
            Theme.DarkScrollbars(inspector);
            inspector.Controls.AddRange(new Control[] {
                insName, insInfo, txtDevices, btnCopyDevices,
                Section("Tier"), Group(btnFree, btnPro, btnLifetime),
                Section("Seats (1-8)"), Group(btnSeatDown, lblSeats, btnSeatUp),
                Section("Perpetual Escrow Key"), txtEscrow, Group(btnEscrow, btnCopyEscrow),
                Section("Account"), Group(btnExtend, btnQuota, btnDevices, btnDelete),
                Section("Add / Update User"),
                Theme.Label("Username", Theme.Muted), txtUser,
                Theme.Label("Password / new PIN", Theme.Muted), txtPass,
                btnSaveUser });

            return Columns(list, Theme.Card(inspector), 420);
        }

        static Label Section(string text)
        {
            Label l = Theme.Heading(text);
            l.Margin = new Padding(0, 14, 0, 6);
            return l;
        }

        static FlowLayoutPanel Group(params Control[] items)
        {
            FlowLayoutPanel p = Theme.Row(items);
            p.Dock = DockStyle.None;
            p.MaximumSize = new Size(350, 0);
            return p;
        }

        static TableLayoutPanel Columns(Control left, Control right, int rightWidth)
        {
            TableLayoutPanel t = new TableLayoutPanel();
            t.Dock = DockStyle.Fill;
            t.ColumnCount = 2;
            t.RowCount = 1;
            t.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            t.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, rightWidth));
            t.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
            t.Controls.Add(left, 0, 0);
            t.Controls.Add(right, 1, 0);
            return t;
        }

        Control VouchersTab()
        {
            cmbPlan = new ComboBox();
            cmbPlan.DropDownStyle = ComboBoxStyle.DropDownList;
            cmbPlan.FlatStyle = FlatStyle.Flat;
            cmbPlan.BackColor = Theme.Window;
            cmbPlan.ForeColor = Theme.Text;
            cmbPlan.Items.AddRange(new object[] { "T2 PRO", "T3 LIFETIME" });
            cmbPlan.SelectedIndex = 0;
            cmbPlan.Margin = new Padding(0, 5, 16, 8);
            numCodes = new NumericUpDown();
            numCodes.Minimum = 1;
            numCodes.Maximum = 50;
            numCodes.Width = 70;
            numCodes.BackColor = Theme.Window;
            numCodes.ForeColor = Theme.Text;
            numCodes.BorderStyle = BorderStyle.FixedSingle;
            numCodes.Margin = new Padding(0, 5, 16, 8);
            btnGenerate = Theme.Button("Generate", Theme.Green, Generate);

            txtCodes = Theme.TextBox(300);
            txtCodes.Dock = DockStyle.Fill;
            txtCodes.ReadOnly = true;
            txtCodes.Multiline = true;
            txtCodes.ScrollBars = ScrollBars.Vertical;
            txtCodes.Font = new Font("Consolas", 11F);
            Theme.DarkScrollbars(txtCodes);

            gridVouchers = MakeGrid("Unused Code:170", "Tier:100", "Created:90", "Copy*:90", "Revoke*:80");
            gridVouchers.CellContentClick += delegate(object s, DataGridViewCellEventArgs e)
            {
                if (e.RowIndex < 0 || e.ColumnIndex < 3) return;
                // Read before any dialog: a refresh may move the rows while it is open.
                string code = ((string[])gridVouchers.Rows[e.RowIndex].Tag)[0];
                if (e.ColumnIndex == 3) CopyText(code, code + " copied to the clipboard.");
                else RevokeVoucher(code);
            };

            Panel list = Theme.Card(gridVouchers,
                Theme.Row(Theme.Label("Tier", Theme.Muted), cmbPlan, Theme.Label("Quantity", Theme.Muted), numCodes, btnGenerate));
            return Columns(list, Theme.Card(txtCodes, Theme.Row(Theme.Heading("Just generated"))), 320);
        }

        Control RevocationsTab()
        {
            gridRevoked = MakeGrid("Account ID:90", "Account Hash:90", "Revoked:80", "Status:200", "Action*:100");
            btnUnrevoke = Theme.Button("Remove from List", Theme.Red, delegate { RemoveRevoked(SelectedKey(gridRevoked)); });
            gridRevoked.SelectionChanged += delegate { if (!filling) UpdateActions(); };
            gridRevoked.CellContentClick += delegate(object s, DataGridViewCellEventArgs e)
            {
                if (live && e.RowIndex >= 0 && e.ColumnIndex == 4) RemoveRevoked(((string[])gridRevoked.Rows[e.RowIndex].Tag)[0]);
            };
            return Theme.Card(gridRevoked, Theme.Row(btnUnrevoke));
        }

        Control AuditTab()
        {
            gridAudit = MakeGrid("Time:120", "Event:130", "Account ID:80", "Callsign:100", "Change / Plan:90", "Voucher:100", "Source:60", "Seats:45");
            txtAuditSearch = Theme.TextBox(280);
            auditCount = Theme.Label("", Theme.Muted);
            txtAuditSearch.TextChanged += delegate { ShowAudit(); };
            return Theme.Card(gridAudit, Theme.Row(Theme.Label("Filter", Theme.Muted), txtAuditSearch, auditCount));
        }

        static ComboBox Choice(int width, params object[] items)
        {
            ComboBox c = new ComboBox();
            c.DropDownStyle = ComboBoxStyle.DropDownList;
            c.FlatStyle = FlatStyle.Flat;
            c.BackColor = Theme.Window;
            c.ForeColor = Theme.Text;
            c.Width = width;
            c.Items.AddRange(items);
            c.SelectedIndex = 0;
            c.Margin = new Padding(0, 5, 8, 8);
            return c;
        }

        static readonly string[] Categories = { "Public", "Industry & Trades", "Outdoor & Marine", "Off-Grid & Lifestyle" };

        Control ChannelsTab()
        {
            treeChannels = new TreeView();
            treeChannels.Dock = DockStyle.Fill;
            treeChannels.BackColor = Theme.Surface;
            treeChannels.ForeColor = Theme.Text;
            treeChannels.LineColor = Theme.Muted;
            treeChannels.BorderStyle = BorderStyle.None;
            treeChannels.HideSelection = false;
            Theme.DarkScrollbars(treeChannels);
            numRetention = new NumericUpDown();
            numRetention.Minimum = 1;
            numRetention.Maximum = 720;
            numRetention.Value = 24;
            numRetention.Width = 70;
            numRetention.BackColor = Theme.Window;
            numRetention.ForeColor = Theme.Text;
            numRetention.BorderStyle = BorderStyle.FixedSingle;
            numRetention.Margin = new Padding(0, 5, 8, 8);
            numRetention.ValueChanged += delegate { if (!showingRetention) retentionEdited = true; };
            numRetention.KeyDown += delegate { retentionEdited = true; };
            btnSaveRetention = Theme.Button("Save", Theme.Blue, SaveRetention);
            txtChan = Theme.TextBox(180);
            txtPin = Theme.TextBox(110);
            btnSaveChannel = Theme.Button("Add / Update Permanent", Theme.Green, SaveChannel);
            btnNewServer = Theme.Button("[1] New Server", Theme.Green, NewServer);
            btnNewFolder = Theme.Button("[2] New Sub-Category (Inside Server)", Theme.Blue, NewSubCategory);
            btnNewSub = Theme.Button("[3] New Voice Channel (Inside Server / Sub-Category)", Theme.Amber, NewSubChannel);
            lblTarget = Theme.Label("", Theme.Muted);
            btnDeleteChannel = Theme.Button("Delete Selected", Theme.Red, DeleteChannel);
            btnCloseRoom = Theme.Button("Reset Room", Theme.Amber, CloseRoom);
            lblRooms = Theme.Label("", Theme.Muted);
            txtChan.TextChanged += delegate { UpdateActions(); };
            treeChannels.AfterSelect += delegate { TreeSelected(); };
            Panel rooms = Theme.Card(treeChannels,
                Theme.Row(Theme.Label("Channel", Theme.Muted), txtChan, Theme.Label("PIN (blank = open)", Theme.Muted), txtPin,
                    btnSaveChannel, btnDeleteChannel, btnCloseRoom),
                Theme.Row(btnNewServer, btnNewFolder, btnNewSub),
                Theme.Row(lblTarget),
                Theme.Row(Theme.Label("Empty Channel Retention (Hours)", Theme.Muted), numRetention, btnSaveRetention, lblRooms));

            lblService1 = Theme.Label("", Theme.Muted);
            lblService2 = Theme.Label("", Theme.Muted);
            lblService1.MinimumSize = lblService2.MinimumSize = new Size(380, 0);
            localControls = Theme.Row(
                Theme.Button("Start All", Theme.Green, delegate { liveKit.Start(); server.Start(); }),
                Theme.Button("Stop All", Theme.Red, delegate { server.Stop(); liveKit.Stop(); }),
                Theme.Button("Restart All", Theme.Amber, delegate { server.Stop(); liveKit.Restart(); server.Start(); }));
            localControls.Controls.AddRange(new Control[] {
                lblService1,
                Theme.Button("Start", Theme.Border, liveKit.Start),
                Theme.Button("Stop", Theme.Border, liveKit.Stop),
                Theme.Button("Restart", Theme.Border, liveKit.Restart),
                lblService2,
                Theme.Button("Start", Theme.Border, server.Start),
                Theme.Button("Stop", Theme.Border, server.Stop),
                Theme.Button("Restart", Theme.Border, server.Restart) });
            localControls.SetFlowBreak(localControls.Controls[2], true);
            localControls.SetFlowBreak(localControls.Controls[3], true);
            localControls.SetFlowBreak(localControls.Controls[6], true);
            localControls.SetFlowBreak(localControls.Controls[7], true);
            lblLocalNote = Theme.Label("", Theme.Muted);

            logs = new RichTextBox();
            logs.Dock = DockStyle.Fill;
            logs.ReadOnly = true;
            logs.WordWrap = false;
            logs.BackColor = Theme.Window;
            logs.ForeColor = Theme.Text;
            logs.Font = new Font("Consolas", 9F);
            logs.BorderStyle = BorderStyle.None;
            Theme.DarkScrollbars(logs);
            chkVerbose = new CheckBox();
            chkVerbose.Text = "Show Raw Logs";
            chkVerbose.AutoSize = true;
            chkVerbose.ForeColor = Theme.Muted;
            chkVerbose.Margin = new Padding(8, 8, 12, 8);
            lblLocalNote.MaximumSize = new Size(380, 0);
            Panel controls = new Panel();
            controls.Dock = DockStyle.Left;
            controls.Width = 400;
            controls.AutoScroll = true;
            Theme.DarkScrollbars(controls);
            controls.Controls.Add(localControls);
            controls.Controls.Add(Theme.Row(lblLocalNote));
            Panel output = new Panel();
            output.Dock = DockStyle.Fill;
            output.Controls.Add(logs);
            output.Controls.Add(controls);
            Panel local = Theme.Card(output,
                Theme.Row(Theme.Heading("Local Server & Log"), chkVerbose, Theme.Button("Clear", Theme.Border, delegate { logs.Clear(); })));

            TableLayoutPanel t = new TableLayoutPanel();
            t.Dock = DockStyle.Fill;
            t.ColumnCount = 1;
            t.RowCount = 2;
            t.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            t.RowStyles.Add(new RowStyle(SizeType.Percent, 65));
            t.RowStyles.Add(new RowStyle(SizeType.Percent, 35));
            t.Controls.Add(rooms, 0, 0);
            t.Controls.Add(local, 0, 1);
            return t;
        }

        void ShowTab(int index)
        {
            for (int i = 0; i < tabPages.Count; i++)
            {
                tabPages[i].Visible = i == index;
                tabButtons[i].BackColor = i == index ? Theme.Blue : Theme.Surface;
                tabButtons[i].ForeColor = i == index ? Color.White : Theme.Muted;
            }
        }

        void BuildUi()
        {
            SuspendLayout();
            // Everything below is laid out for 96 DPI; ResumeLayout scales it to the real one.
            AutoScaleDimensions = new SizeF(96F, 96F);
            AutoScaleMode = AutoScaleMode.Dpi;
            Text = "ProxNode Server Manager";
            Font = new Font("Segoe UI", 9.5F);
            BackColor = Theme.Window;
            ForeColor = Theme.Text;
            ClientSize = new Size(1320, 840);
            StartPosition = FormStartPosition.CenterScreen;
            Theme.DarkTitleBar(this);

            Control top = ConnectionBar();
            string[] titles = { "Users && Seats", "Vouchers", "Revocations", "Audit Log", "Channels, Rooms && Local Log" };
            Control[] pages = { UsersTab(), VouchersTab(), RevocationsTab(), AuditTab(), ChannelsTab() };

            FlowLayoutPanel nav = Theme.Row();
            nav.Padding = new Padding(16, 12, 16, 0);
            Panel content = new Panel();
            content.Dock = DockStyle.Fill;
            content.Padding = new Padding(10, 0, 10, 4);
            for (int i = 0; i < titles.Length; i++)
            {
                int index = i;
                Button tab = Theme.Button(titles[i], Theme.Surface, delegate { ShowTab(index); });
                tabButtons.Add(tab);
                nav.Controls.Add(tab);
                pages[i].Dock = DockStyle.Fill;
                tabPages.Add(pages[i]);
                content.Controls.Add(pages[i]);
            }

            status = new Label();
            status.Dock = DockStyle.Bottom;
            status.Height = 30;
            status.AutoEllipsis = true;
            status.UseMnemonic = false;
            status.TextAlign = ContentAlignment.MiddleLeft;
            status.Padding = new Padding(16, 0, 16, 0);
            status.BackColor = Theme.Surface;
            status.ForeColor = Theme.Muted;

            // Docking runs from the last control added to the first.
            Controls.Add(content);
            Controls.Add(nav);
            Controls.Add(top);
            Controls.Add(status);
            ShowTab(0);
            UpdateServiceLabels();
            ResumeLayout(false);
            PerformLayout();

            // Never larger than the screen, e.g. 1920x1080 at 150 %.
            Rectangle screen = Screen.PrimaryScreen.WorkingArea;
            MinimumSize = new Size(Math.Min(Px(1180), screen.Width), Math.Min(Px(760), screen.Height));
            if (Width > screen.Width || Height > screen.Height) WindowState = FormWindowState.Maximized;
        }

        [DllImport("user32.dll")]
        static extern bool SetProcessDPIAware();

        [STAThread]
        static void Main()
        {
            bool first;
            // A second manager would kill the first one's servers when freeing the ports.
            using (Mutex mutex = new Mutex(true, "ProxNodeServerManager", out first))
            {
                if (!first)
                {
                    MessageBox.Show("ProxNode Server Manager is already running.", "ProxNode Server Manager");
                    return;
                }
                SetProcessDPIAware();
                // .NET 4.x does not offer TLS 1.2 by default on every machine; 3072 is Tls12.
                ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12 | (SecurityProtocolType)3072;
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new MainForm());
            }
        }
    }
}
