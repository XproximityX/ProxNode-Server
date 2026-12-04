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
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

[assembly: AssemblyTitle("ProxNode Server Manager")]
[assembly: AssemblyProduct("ProxNode")]
[assembly: AssemblyVersion("1.0.0.0")]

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

    class MainForm : Form
    {
        const string FallbackDir = @"C:\ProxNode\Server";
        const string LiveKitExe = @"C:\livekit\livekit-server.exe";
        const string LiveKitArgs = "--dev --bind 0.0.0.0";
        const string LocalUrl = "http://127.0.0.1:3001";
        const string PublicAdminUrl = "https://proxnode.co.nz/admin";
        // The server's own fallback when it has no admin.key (src/admin.ts).
        const string DefaultAdminKey = "proxnode-admin-2026";
        static readonly Color Back = Color.FromArgb(15, 15, 18);
        static readonly Color Panel1 = Color.FromArgb(28, 28, 33);
        static readonly Color Blue = Color.FromArgb(37, 99, 235);
        static readonly Color Green = Color.FromArgb(22, 163, 74);
        static readonly Color Red = Color.FromArgb(220, 38, 38);
        static readonly Color Amber = Color.FromArgb(180, 83, 9);
        static readonly Color Gray = Color.FromArgb(63, 63, 70);

        readonly string serverDir;
        readonly Service liveKit, server;
        Label lblLk, lblSrv, lblRooms;
        ListView lvRooms, lvUsers, lvVouchers, lvRevoked;
        TextBox txtUser, txtPass, txtChan, txtPin;
        ComboBox cmbPlan;
        NumericUpDown numCodes;
        RichTextBox logs;
        CheckBox chkVerbose;
        readonly System.Windows.Forms.Timer roomTimer = new System.Windows.Forms.Timer();
        bool fetching, filling;
        int edits; // a state fetched before the latest edit is stale and gets dropped
        int freeMinutes = 30;
        readonly Dictionary<string, string> escrowKeys = new Dictionary<string, string>();
        readonly Dictionary<string, int> seatCounts = new Dictionary<string, int>();

        static string ResolveServerDir()
        {
            string here = AppDomain.CurrentDomain.BaseDirectory;
            return File.Exists(Path.Combine(here, "package.json")) ? here.TrimEnd('\\') : FallbackDir;
        }

        public MainForm()
        {
            serverDir = ResolveServerDir();
            liveKit = NewService("LIVEKIT", 7880, DescribeLiveKit);
            server = NewService("SERVER", 3001, DescribeServer);
            BuildUi();
            SetBadge(lblLk, liveKit);
            SetBadge(lblSrv, server);

            roomTimer.Interval = 3000;
            roomTimer.Tick += delegate { RefreshState(); };
            roomTimer.Start();
            Shown += delegate
            {
                AppendLog("SYSTEM", "Server folder: " + serverDir);
                if (!File.Exists(Path.Combine(serverDir, "package.json")))
                    AppendLog("SYSTEM", "ERROR: no package.json in that folder.");
            };
            FormClosing += OnClosingForm;
        }

        Service NewService(string name, int port, Func<ProcessStartInfo> describe)
        {
            Service s = new Service();
            s.Name = name;
            s.Port = port;
            s.Describe = describe;
            s.Log = AppendLog;
            s.Ui = this;
            s.Changed = delegate
            {
                if (lblLk == null) return;
                SetBadge(lblLk, liveKit);
                SetBadge(lblSrv, server);
            };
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
            if (!File.Exists(Path.Combine(serverDir, "package.json")))
            {
                AppendLog("SERVER", "ERROR: no package.json in " + serverDir);
                return null;
            }
            ProcessStartInfo info = new ProcessStartInfo("cmd.exe", "/d /c npm.cmd start");
            info.WorkingDirectory = serverDir;
            return info;
        }

        void OnClosingForm(object sender, FormClosingEventArgs e)
        {
            bool active = liveKit.Running || liveKit.Waiting || server.Running || server.Waiting;
            if (active && e.CloseReason == CloseReason.UserClosing &&
                MessageBox.Show(this, "Closing the manager stops the server. Close it?", Text, MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes)
            {
                e.Cancel = true;
                return;
            }
            roomTimer.Stop();
            server.Stop();
            liveKit.Stop();
        }

        // ---------- UI ----------

        static Button MakeButton(string text, Color color, Action click)
        {
            Button b = new Button();
            b.Text = text;
            b.AutoSize = true;
            b.MinimumSize = new Size(80, 30);
            b.FlatStyle = FlatStyle.Flat;
            b.FlatAppearance.BorderSize = 0;
            b.BackColor = color;
            b.ForeColor = Color.White;
            b.Click += delegate { click(); };
            return b;
        }

        static Label MakeLabel(string text)
        {
            Label l = new Label();
            l.Text = text;
            l.AutoSize = true;
            l.Margin = new Padding(3, 9, 3, 3);
            return l;
        }

        static FlowLayoutPanel Row(params Control[] items)
        {
            FlowLayoutPanel p = new FlowLayoutPanel();
            p.Dock = DockStyle.Top;
            p.AutoSize = true;
            p.Padding = new Padding(6);
            p.Controls.AddRange(items);
            return p;
        }

        static ListView MakeList(params string[] columns)
        {
            ListView lv = new ListView();
            lv.Dock = DockStyle.Fill;
            lv.View = View.Details;
            lv.FullRowSelect = true;
            lv.HideSelection = false;
            lv.MultiSelect = false;
            typeof(Control).GetProperty("DoubleBuffered", BindingFlags.NonPublic | BindingFlags.Instance).SetValue(lv, true, null);
            lv.BackColor = Panel1;
            lv.ForeColor = Color.White;
            lv.BorderStyle = BorderStyle.None;
            foreach (string c in columns) lv.Columns.Add(c, c == "Connected Participants" ? 320 : 150);
            return lv;
        }

        static TextBox MakeText()
        {
            TextBox t = new TextBox();
            t.Width = 160;
            t.Margin = new Padding(3, 6, 10, 3);
            return t;
        }

        static TabPage MakeTab(string title, Control fill, params Control[] top)
        {
            TabPage page = new TabPage(title);
            page.BackColor = Back;
            page.ForeColor = Color.White;
            page.Controls.Add(fill);
            for (int i = top.Length - 1; i >= 0; i--) page.Controls.Add(top[i]);
            return page;
        }

        Control ServiceRow(string title, Service s, out Label status)
        {
            Label name = MakeLabel(title);
            name.AutoSize = false;
            name.Width = 190;
            status = MakeLabel("");
            status.AutoSize = false;
            status.Width = 110;
            status.Font = new Font("Segoe UI", 9F, FontStyle.Bold);
            return Row(name, status,
                MakeButton("Start", Green, s.Start),
                MakeButton("Stop", Red, s.Stop),
                MakeButton("Restart", Amber, s.Restart));
        }

        void BuildUi()
        {
            Text = "ProxNode Server Manager";
            Font = new Font("Segoe UI", 9F);
            BackColor = Back;
            ForeColor = Color.White;
            ClientSize = new Size(1040, 760);
            MinimumSize = new Size(760, 560);
            StartPosition = FormStartPosition.CenterScreen;
            try { Icon = SystemIcons.Application; } catch (Exception) { }

            Control header = Row(
                MakeButton("Start All", Green, delegate { liveKit.Start(); server.Start(); }),
                MakeButton("Stop All", Red, delegate { server.Stop(); liveKit.Stop(); }),
                MakeButton("Restart All", Amber, delegate { server.Stop(); liveKit.Restart(); server.Start(); }),
                MakeButton("Open Web Admin", Blue, delegate { OpenUrl(LocalUrl + "/admin"); }),
                MakeButton("proxnode.co.nz Admin", Gray, delegate { OpenUrl(PublicAdminUrl); }),
                MakeLabel("Server IP: " + LanIps()));

            Control lkRow = ServiceRow("LiveKit SFU (:7880)", liveKit, out lblLk);
            Control srvRow = ServiceRow("Token Server (:3001)", server, out lblSrv);

            // Dashboard
            lvRooms = MakeList("Channel Name", "Type", "PIN", "Users", "Connected Participants");
            lblRooms = MakeLabel("Waiting for server...");
            txtChan = MakeText();
            txtPin = MakeText();
            lvRooms.SelectedIndexChanged += delegate
            {
                if (filling || lvRooms.SelectedItems.Count == 0) return;
                txtChan.Text = lvRooms.SelectedItems[0].Text;
                txtPin.Text = "";
            };
            TabPage dashboard = MakeTab("Dashboard & Channels", lvRooms,
                lkRow, srvRow,
                Row(MakeLabel("Channel:"), txtChan, MakeLabel("PIN (blank = open):"), txtPin,
                    MakeButton("Add / Update", Blue, SaveChannel),
                    MakeButton("Delete Channel", Red, DeleteChannel),
                    MakeButton("Reset Room", Amber, CloseRoom)),
                Row(MakeButton("Refresh", Gray, RefreshState), lblRooms));

            // Users
            lvUsers = MakeList("Account ID", "Username", "Callsign", "Plan", "Devices", "Expires", "WAN Today", "Online", "Escrow Key");
            int[] widths = { 90, 120, 110, 90, 60, 85, 150, 55, 75 };
            for (int i = 0; i < widths.Length; i++) lvUsers.Columns[i].Width = widths[i];
            txtUser = MakeText();
            txtPass = MakeText();
            lvUsers.SelectedIndexChanged += delegate
            {
                if (filling || lvUsers.SelectedItems.Count == 0) return;
                txtUser.Text = (string)lvUsers.SelectedItems[0].Tag;
                txtPass.Text = "";
            };
            TabPage users = MakeTab("Users & Accounts", lvUsers,
                Row(MakeLabel("Username:"), txtUser, MakeLabel("Password / new PIN:"), txtPass,
                    MakeButton("Add / Update", Blue, SaveUser)),
                Row(MakeLabel("Selected:"),
                    MakeButton("T1 FREE", Gray, delegate { SetTier("FREE"); }),
                    MakeButton("T2 PRO", Green, delegate { SetTier("MONTHLY"); }),
                    MakeButton("T3 LIFETIME", Green, delegate { SetTier("LIFETIME"); }),
                    MakeButton("Reset Quota", Amber, delegate { UserAction("POST", "/wan-reset", null); }),
                    MakeButton("+30 Days", Blue, delegate { UserAction("POST", "/extend", null); }),
                    MakeButton("Clear Devices", Gray, delegate { UserAction("POST", "/clear-devices", "Sign out every device of {0}?"); }),
                    MakeButton("Remove", Red, delegate { UserAction("DELETE", "", "Remove {0}?"); })),
                Row(MakeLabel("Seats (1–8):"),
                    MakeButton("-", Gray, delegate { ChangeSeats(-1); }),
                    MakeButton("+", Gray, delegate { ChangeSeats(1); }),
                    MakeButton("Approve Escrow", Amber, delegate { UserAction("POST", "/approve-escrow", "Release the Perpetual Escrow Key of {0}? It works offline forever."); }),
                    MakeButton("Copy Escrow Key", Gray, CopyEscrowKey)));

            // Vouchers
            lvVouchers = MakeList("Unused Code", "Plan", "Created");
            lvVouchers.Columns[0].Width = 220;
            cmbPlan = new ComboBox();
            cmbPlan.DropDownStyle = ComboBoxStyle.DropDownList;
            cmbPlan.Items.AddRange(new object[] { "T2 PRO", "T3 LIFETIME" });
            cmbPlan.SelectedIndex = 0;
            cmbPlan.Margin = new Padding(3, 6, 10, 3);
            numCodes = new NumericUpDown();
            numCodes.Minimum = 1;
            numCodes.Maximum = 50;
            numCodes.Width = 60;
            numCodes.Margin = new Padding(3, 7, 10, 3);
            TabPage vouchers = MakeTab("Vouchers", lvVouchers,
                Row(MakeLabel("Plan:"), cmbPlan, MakeLabel("Count:"), numCodes,
                    MakeButton("Generate", Blue, Generate),
                    MakeButton("Copy Selected", Gray, CopyCode)));

            // Revoked accounts
            lvRevoked = MakeList("Account ID", "Account Hash", "Revoked", "Status");
            lvRevoked.Columns[3].Width = 280;
            TabPage revoked = MakeTab("Revoked Accounts", lvRevoked,
                Row(MakeButton("Remove from List", Red, RemoveRevoked)));

            TabControl tabs = new TabControl();
            tabs.Dock = DockStyle.Fill;
            tabs.TabPages.AddRange(new TabPage[] { dashboard, users, vouchers, revoked });

            logs = new RichTextBox();
            logs.Dock = DockStyle.Fill;
            logs.ReadOnly = true;
            logs.WordWrap = false;
            logs.BackColor = Color.Black;
            logs.ForeColor = Color.Gainsboro;
            logs.Font = new Font("Consolas", 9F);
            logs.BorderStyle = BorderStyle.None;
            chkVerbose = new CheckBox();
            chkVerbose.Text = "Show Raw Logs";
            chkVerbose.AutoSize = true;
            chkVerbose.Margin = new Padding(10, 7, 10, 3);

            SplitContainer split = new SplitContainer();
            split.Dock = DockStyle.Fill;
            split.Orientation = Orientation.Horizontal;
            split.Size = new Size(1040, 710);
            split.SplitterDistance = 450;
            split.Panel1.Controls.Add(tabs);
            split.Panel2.Controls.Add(logs);
            split.Panel2.Controls.Add(Row(MakeLabel("Activity Log"), chkVerbose,
                MakeButton("Clear Logs", Gray, delegate { logs.Clear(); })));

            Controls.Add(split);
            Controls.Add(header);
        }

        void SetBadge(Label label, Service s)
        {
            label.Text = s.Running ? "RUNNING" : s.Waiting ? "RESTARTING" : "STOPPED";
            label.ForeColor = s.Running ? Color.LimeGreen : s.Waiting ? Color.Orange : Color.Tomato;
        }

        void OpenUrl(string url)
        {
            try { Process.Start(url); }
            catch (Exception ex) { AppendLog("SYSTEM", "ERROR: could not open " + url + ": " + ex.Message); }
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
                : source == "LIVEKIT" ? Color.SkyBlue : source == "SERVER" ? Color.PaleGreen : Color.Gainsboro;
            logs.AppendText(DateTime.Now.ToString("HH:mm:ss") + " [" + source + "] " + line + Environment.NewLine);
            logs.SelectionStart = logs.TextLength;
            logs.ScrollToCaret();
        }

        // ---------- /admin API: the server is the only reader and writer of its data ----------

        string AdminKey()
        {
            try
            {
                string file = Path.Combine(serverDir, "admin.key");
                string key = File.Exists(file) ? File.ReadAllText(file).Trim() : "";
                if (key.Length > 0) return key;
            }
            catch (Exception ex) { AppendLog("SYSTEM", "ERROR: could not read admin.key: " + ex.Message); }
            return DefaultAdminKey;
        }

        static Dictionary<string, object> Parse(string json)
        {
            return new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(json);
        }

        static string ErrorText(Exception error)
        {
            WebException web = error as WebException;
            if (web != null && web.Response != null)
            {
                try
                {
                    using (StreamReader reader = new StreamReader(web.Response.GetResponseStream()))
                        return Convert.ToString(Parse(reader.ReadToEnd())["error"]);
                }
                catch (Exception) { }
            }
            return error.Message;
        }

        void Api(string method, string path, object body, Action<Dictionary<string, object>> done, Action<string> failed)
        {
            WebClient web = new WebClient();
            web.Proxy = null;
            web.Encoding = Encoding.UTF8;
            web.Headers["x-admin-key"] = AdminKey();
            Action<Exception, Func<string>> finish = delegate(Exception error, Func<string> result)
            {
                web.Dispose();
                if (IsDisposed) return;
                try
                {
                    if (error != null) failed(ErrorText(error));
                    else done(Parse(result()));
                }
                catch (Exception ex) { failed(ex.Message); }
            };
            Uri uri = new Uri(LocalUrl + path);
            if (method == "GET")
            {
                web.DownloadStringCompleted += delegate(object s, DownloadStringCompletedEventArgs e) { finish(e.Error, delegate { return e.Result; }); };
                web.DownloadStringAsync(uri);
            }
            else
            {
                web.Headers[HttpRequestHeader.ContentType] = "application/json";
                web.UploadStringCompleted += delegate(object s, UploadStringCompletedEventArgs e) { finish(e.Error, delegate { return e.Result; }); };
                web.UploadStringAsync(uri, method, body == null ? "" : new JavaScriptSerializer().Serialize(body));
            }
        }

        // Also works for a server this window did not start.
        void RefreshState()
        {
            if (fetching) return;
            fetching = true;
            int asOf = edits;
            Api("GET", "/admin/api/state", null,
                delegate(Dictionary<string, object> state)
                {
                    fetching = false;
                    if (asOf != edits) { RefreshState(); return; }
                    ShowState(state);
                },
                delegate(string error)
                {
                    fetching = false;
                    lvRooms.Items.Clear();
                    lvUsers.Items.Clear();
                    lvVouchers.Items.Clear();
                    lvRevoked.Items.Clear();
                    lblRooms.Text = "Waiting for server (" + error + ")";
                });
        }

        void Edit(string method, string path, object body, string what, Action<Dictionary<string, object>> done)
        {
            edits++;
            Api(method, path, body,
                delegate(Dictionary<string, object> reply)
                {
                    edits++;
                    AppendLog("SYSTEM", what);
                    if (done != null) done(reply);
                    RefreshState();
                },
                delegate(string error)
                {
                    AppendLog("SYSTEM", "ERROR: " + what + " failed: " + error);
                    Warn(what + " failed: " + error);
                });
        }

        static string PlanLabel(object plan)
        {
            string p = Convert.ToString(plan);
            return p == "FREE" ? "T1 FREE" : p == "MONTHLY" ? "T2 PRO" : "T3 LIFETIME";
        }

        static string Date(object ms)
        {
            long value = Convert.ToInt64(ms);
            return value <= 0 ? "" : new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc).AddMilliseconds(value).ToLocalTime().ToString("yyyy-MM-dd");
        }

        static IEnumerable<Dictionary<string, object>> Records(Dictionary<string, object> state, string name)
        {
            return ((ArrayList)state[name]).Cast<Dictionary<string, object>>();
        }

        /// <summary>Replaces the rows only when something changed, keeping the selection and scroll position.</summary>
        void Fill(ListView list, List<ListViewItem> items)
        {
            Func<ListViewItem, string> text = i => string.Join("\t", i.SubItems.Cast<ListViewItem.ListViewSubItem>().Select(c => c.Text).ToArray());
            if (list.Items.Cast<ListViewItem>().Select(text).SequenceEqual(items.Select(text))) return;
            string selected = list.SelectedItems.Count > 0 ? list.SelectedItems[0].Name : null;
            int top = list.IsHandleCreated && list.TopItem != null ? list.TopItem.Index : 0;
            filling = true;
            list.BeginUpdate();
            list.Items.Clear();
            list.Items.AddRange(items.ToArray());
            foreach (ListViewItem item in items) item.Selected = item.Name == selected;
            list.EndUpdate();
            if (top > 0 && items.Count > 0 && list.IsHandleCreated) list.TopItem = items[Math.Min(top, items.Count - 1)];
            filling = false;
        }

        static ListViewItem MakeItem(string key, params string[] cells)
        {
            ListViewItem item = new ListViewItem(cells);
            item.Name = key;
            item.Tag = key;
            return item;
        }

        void ShowState(Dictionary<string, object> state)
        {
            freeMinutes = Convert.ToInt32(state["freeWanMinutes"]);

            List<ListViewItem> rooms = Records(state, "rooms").Select(r =>
            {
                string people = string.Join(", ", ((ArrayList)r["participants"]).Cast<object>().Select(o => Convert.ToString(o)).ToArray());
                string name = Convert.ToString(r["name"]);
                return MakeItem(name, name,
                    Convert.ToBoolean(r["permanent"]) ? "Always-Active" : "Temporary",
                    Convert.ToBoolean(r["hasPin"]) ? "PIN" : "Open",
                    Convert.ToString(r["numParticipants"]),
                    people.Length > 0 ? people : "(empty)");
            }).ToList();
            Fill(lvRooms, rooms);

            escrowKeys.Clear();
            seatCounts.Clear();
            Fill(lvUsers, Records(state, "users").Select(u =>
            {
                string name = Convert.ToString(u["username"]);
                string id = Convert.ToString(u["accountId"]);
                string plan = Convert.ToString(u["planType"]);
                int used = (int)(Convert.ToDouble(u["wanUsedSec"]) / 60);
                string quota = Convert.ToString(u["tier"]) == "free"
                    ? used + "m of " + freeMinutes + "m (" + Math.Max(0, freeMinutes - used) + "m left)"
                    : "Unlimited" + (used > 0 ? " (" + used + "m used)" : "");
                bool released = u.ContainsKey("escrowReleased") && Convert.ToBoolean(u["escrowReleased"]);
                if (released) escrowKeys[name] = Convert.ToString(u["escrowKey"]);
                seatCounts[name] = Convert.ToInt32(u["maxDevices"]);
                return MakeItem(name,
                    id.Length > 0 ? id : "-",
                    name,
                    u.ContainsKey("callsign") ? Convert.ToString(u["callsign"]) : "",
                    PlanLabel(plan),
                    id.Length > 0 ? u["devices"] + "/" + u["maxDevices"] : "-",
                    plan == "MONTHLY" ? Date(u["tierExpiresAt"]) : plan == "LIFETIME" ? "Never" : "-",
                    quota,
                    Convert.ToBoolean(u["online"]) ? "Yes" : "",
                    plan != "LIFETIME" ? "-" : released ? "Released" : "HELD");
            }).ToList());

            // A server from before this version sends no list.
            if (state.ContainsKey("revoked"))
                Fill(lvRevoked, Records(state, "revoked").Select(r =>
                {
                    string id = Convert.ToString(r["accountId"]);
                    return MakeItem(id, id, Convert.ToString(r["accountHash"]), Date(r["revokedAt"]),
                        "Reset Confirmed (" + r["confirmed"] + "/" + r["total"] + " devices)");
                }).ToList());

            Fill(lvVouchers, Records(state, "vouchers").Select(v =>
                MakeItem(Convert.ToString(v["code"]), Convert.ToString(v["code"]), PlanLabel(v["plan"]), Date(v["createdAt"]))).ToList());

            lblRooms.Text = "Updated " + DateTime.Now.ToString("HH:mm:ss") + "  |  " + rooms.Count + " channels  |  " +
                state["activeSessions"] + " sessions  |  uptime " + Convert.ToInt64(state["uptimeSeconds"]) / 60 + "m";
        }

        static string Esc(string segment) { return Uri.EscapeDataString(segment); }

        string SelectedUser()
        {
            if (lvUsers.SelectedItems.Count > 0) return (string)lvUsers.SelectedItems[0].Tag;
            Warn("Select a user in the list first.");
            return null;
        }

        void UserAction(string method, string action, string confirm)
        {
            string name = SelectedUser();
            if (name == null || (confirm != null && !Confirm(string.Format(confirm, name)))) return;
            string what = action.Length == 0 ? "Remove " + name : action.Substring(1) + " for " + name;
            Edit(method, "/admin/api/users/" + Esc(name) + action, null, what, null);
        }

        void SetTier(string plan)
        {
            string name = SelectedUser();
            if (name == null) return;
            Dictionary<string, object> body = new Dictionary<string, object>();
            body["planType"] = plan;
            Edit("POST", "/admin/api/users/" + Esc(name) + "/tier", body, "Set " + name + " to " + PlanLabel(plan), null);
        }

        void ChangeSeats(int step)
        {
            string name = SelectedUser();
            if (name == null || !seatCounts.ContainsKey(name)) return;
            int seats = Math.Max(1, Math.Min(8, seatCounts[name] + step));
            if (seats == seatCounts[name]) return;
            Dictionary<string, object> body = new Dictionary<string, object>();
            body["seats"] = seats;
            Edit("POST", "/admin/api/users/" + Esc(name) + "/seats", body, "Set " + name + " to " + seats + " seat(s)", null);
        }

        void CopyEscrowKey()
        {
            string name = SelectedUser();
            if (name == null) return;
            if (!escrowKeys.ContainsKey(name)) { Warn("No released escrow key for " + name + "."); return; }
            CopyText(escrowKeys[name]);
            AppendLog("SYSTEM", "Escrow key of " + name + " copied to the clipboard.");
        }

        void RemoveRevoked()
        {
            if (lvRevoked.SelectedItems.Count == 0) { Warn("Select an account in the list first."); return; }
            string id = lvRevoked.SelectedItems[0].Text;
            if (!Confirm("Remove " + id + " from the revocation list? Phones that have not heard it keep their key.")) return;
            Edit("DELETE", "/admin/api/revocations/" + Esc(id), null, "Remove " + id + " from the revocation list", null);
        }

        void SaveUser()
        {
            Dictionary<string, object> body = new Dictionary<string, object>();
            body["username"] = txtUser.Text.Trim();
            body["password"] = txtPass.Text.Trim();
            Edit("POST", "/admin/api/users", body, "Save user " + txtUser.Text.Trim(), delegate { txtPass.Text = ""; });
        }

        void SaveChannel()
        {
            Dictionary<string, object> body = new Dictionary<string, object>();
            body["name"] = txtChan.Text.Trim();
            body["pin"] = txtPin.Text.Trim();
            Edit("POST", "/admin/api/channels", body, "Save channel " + txtChan.Text.Trim(), null);
        }

        void DeleteChannel()
        {
            string name = txtChan.Text.Trim();
            if (name.Length == 0 || !Confirm("Delete channel '" + name + "'?")) return;
            Edit("DELETE", "/admin/api/channels/" + Esc(name), null, "Delete channel " + name, null);
        }

        void CloseRoom()
        {
            string name = txtChan.Text.Trim();
            if (name.Length == 0 || !Confirm("Disconnect everyone in '" + name + "'?")) return;
            Edit("POST", "/admin/api/rooms/" + Esc(name) + "/close", null, "Reset room " + name, null);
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
                    CopyText(string.Join(Environment.NewLine, codes));
                    MessageBox.Show(this, string.Join(Environment.NewLine, codes) + Environment.NewLine + Environment.NewLine + "Copied to the clipboard.", Text);
                });
        }

        void CopyCode()
        {
            if (lvVouchers.SelectedItems.Count > 0) CopyText(lvVouchers.SelectedItems[0].Text);
        }

        void CopyText(string text)
        {
            try { Clipboard.SetText(text); }
            catch (Exception ex) { AppendLog("SYSTEM", "ERROR: could not copy: " + ex.Message); }
        }

        void Warn(string message)
        {
            MessageBox.Show(this, message, Text, MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }

        bool Confirm(string message)
        {
            return MessageBox.Show(this, message, Text, MessageBoxButtons.YesNo, MessageBoxIcon.Question) == DialogResult.Yes;
        }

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
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new MainForm());
            }
        }
    }
}
