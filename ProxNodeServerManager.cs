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
        static readonly string[] FreeChannels = { "Alpha", "Bravo" };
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
        ListView lvRooms, lvUsers, lvChannels;
        TextBox txtUser, txtPass, txtChan, txtPin;
        RichTextBox logs;
        CheckBox chkVerbose;
        readonly System.Windows.Forms.Timer roomTimer = new System.Windows.Forms.Timer();
        bool fetching;

        string UsersFile { get { return Path.Combine(serverDir, "users.txt"); } }
        string ChannelsFile { get { return Path.Combine(serverDir, "channels.txt"); } }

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
            LoadUsers();
            LoadChannels();
            SetBadge(lblLk, liveKit);
            SetBadge(lblSrv, server);

            roomTimer.Interval = 3000;
            roomTimer.Tick += delegate { RefreshRooms(); };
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
            string tsNode = Path.Combine(serverDir, @"node_modules\.bin\ts-node.cmd");
            string command = File.Exists(tsNode) ? @"node_modules\.bin\ts-node.cmd src\index.ts" : "npm.cmd start";
            ProcessStartInfo info = new ProcessStartInfo("cmd.exe", "/d /c " + command);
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
            ClientSize = new Size(940, 720);
            MinimumSize = new Size(760, 560);
            StartPosition = FormStartPosition.CenterScreen;
            try { Icon = SystemIcons.Application; } catch (Exception) { }

            Control header = Row(
                MakeButton("Start All", Green, delegate { liveKit.Start(); server.Start(); }),
                MakeButton("Stop All", Red, delegate { server.Stop(); liveKit.Stop(); }),
                MakeButton("Restart All", Amber, delegate { server.Stop(); liveKit.Restart(); server.Start(); }),
                MakeButton("Open Web Admin", Blue, delegate { OpenUrl("http://localhost:3001/admin"); }),
                MakeLabel("Server IP: " + LanIps()));

            Control lkRow = ServiceRow("LiveKit SFU (:7880)", liveKit, out lblLk);
            Control srvRow = ServiceRow("Token Server (:3001)", server, out lblSrv);

            // Dashboard
            lvRooms = MakeList("Channel Name", "Type", "PIN", "Users", "Connected Participants");
            lblRooms = MakeLabel("Waiting for server...");
            TabPage dashboard = MakeTab("Dashboard & Room Overview", lvRooms,
                lkRow, srvRow, Row(MakeButton("Refresh", Gray, RefreshRooms), lblRooms));

            // Users
            lvUsers = MakeList("Username", "Password", "Tier");
            txtUser = MakeText();
            txtPass = MakeText();
            lvUsers.SelectedIndexChanged += delegate
            {
                if (lvUsers.SelectedItems.Count == 0) return;
                txtUser.Text = lvUsers.SelectedItems[0].Text;
                txtPass.Text = (string)lvUsers.SelectedItems[0].Tag;
            };
            TabPage users = MakeTab("Users & Passwords", lvUsers, Row(
                MakeLabel("Username:"), txtUser, MakeLabel("Password:"), txtPass,
                MakeButton("Add / Update", Blue, SaveUser),
                MakeButton("Remove Selected", Red, DeleteUser)));

            // Channels
            lvChannels = MakeList("Channel Name", "PIN Protection");
            txtChan = MakeText();
            txtPin = MakeText();
            lvChannels.SelectedIndexChanged += delegate
            {
                if (lvChannels.SelectedItems.Count == 0) return;
                txtChan.Text = lvChannels.SelectedItems[0].Text;
                txtPin.Text = (string)lvChannels.SelectedItems[0].Tag;
            };
            TabPage channels = MakeTab("Always-Active Channels", lvChannels, Row(
                MakeLabel("Channel Name:"), txtChan, MakeLabel("PIN (optional):"), txtPin,
                MakeButton("Add / Update", Blue, SaveChannel),
                MakeButton("Remove Selected", Red, DeleteChannel)));

            TabControl tabs = new TabControl();
            tabs.Dock = DockStyle.Fill;
            tabs.TabPages.AddRange(new TabPage[] { dashboard, users, channels });
            tabs.SelectedIndexChanged += delegate { LoadUsers(); LoadChannels(); };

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
            split.Size = new Size(940, 670);
            split.SplitterDistance = 360;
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

        // ---------- Rooms ----------

        void RefreshRooms()
        {
            if (fetching) return;
            if (!server.Running)
            {
                lvRooms.Items.Clear();
                lblRooms.Text = "Waiting for server...";
                return;
            }
            fetching = true;
            WebClient web = new WebClient();
            web.Proxy = null;
            web.Encoding = Encoding.UTF8;
            web.Headers[HttpRequestHeader.CacheControl] = "no-cache";
            web.DownloadStringCompleted += delegate(object s, DownloadStringCompletedEventArgs e)
            {
                fetching = false;
                web.Dispose();
                if (IsDisposed) return;
                try
                {
                    if (e.Error != null) throw e.Error;
                    ShowRooms(e.Result);
                }
                catch (Exception ex) { lblRooms.Text = "Waiting for server (" + ex.Message + ")"; }
            };
            web.DownloadStringAsync(new Uri("http://127.0.0.1:3001/rooms"));
        }

        void ShowRooms(string json)
        {
            Dictionary<string, object> root = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(json);
            ArrayList rooms = (ArrayList)root["rooms"];
            lvRooms.BeginUpdate();
            lvRooms.Items.Clear();
            foreach (Dictionary<string, object> r in rooms)
            {
                string people = string.Join(", ", ((ArrayList)r["participants"]).Cast<object>().Select(o => Convert.ToString(o)).ToArray());
                ListViewItem item = new ListViewItem(Convert.ToString(r["name"]));
                item.SubItems.Add(Convert.ToBoolean(r["permanent"]) ? "Always-Active" : "Temporary");
                item.SubItems.Add(Convert.ToBoolean(r["hasPin"]) ? "PIN" : "Open");
                item.SubItems.Add(Convert.ToString(r["numParticipants"]));
                item.SubItems.Add(people.Length > 0 ? people : "(empty)");
                lvRooms.Items.Add(item);
            }
            lvRooms.EndUpdate();
            lblRooms.Text = "Updated " + DateTime.Now.ToString("HH:mm:ss") + " (" + rooms.Count + " channels)";
        }

        // ---------- users.txt / channels.txt ----------

        static List<string> ReadLines(string file)
        {
            if (!File.Exists(file)) return new List<string>();
            return File.ReadAllLines(file).Select(l => l.Trim()).Where(l => l.Length > 0).ToList();
        }

        // Same replace-by-rename as the server, so it never reads a half-written file. No BOM.
        static void WriteLines(string file, List<string> lines)
        {
            string tmp = file + ".manager.tmp";
            File.WriteAllText(tmp, string.Join("\n", lines.ToArray()) + "\n", new UTF8Encoding(false));
            if (File.Exists(file)) File.Replace(tmp, file, null);
            else File.Move(tmp, file);
        }

        static bool IsKey(string line, string name)
        {
            return !line.StartsWith("#") && line.Split(':')[0].Trim().Equals(name, StringComparison.OrdinalIgnoreCase);
        }

        // users.txt: user:pass[:tier[:usedSec:date]]
        static readonly Regex UserRest = new Regex(@"^(.+?):(free|pro)(?::(\d+):(\d{4}-\d{2}-\d{2})?)?$", RegexOptions.IgnoreCase);

        bool TryFile(string what, Action action)
        {
            try { action(); return true; }
            catch (Exception ex)
            {
                AppendLog("SYSTEM", "ERROR: " + what + ": " + ex.Message);
                return false;
            }
        }

        void LoadUsers()
        {
            TryFile("read users.txt", delegate
            {
                lvUsers.Items.Clear();
                foreach (string line in ReadLines(UsersFile))
                {
                    int sep = line.IndexOf(':');
                    if (line.StartsWith("#") || sep <= 0) continue;
                    string rest = line.Substring(sep + 1).Trim();
                    Match m = UserRest.Match(rest);
                    string password = m.Success ? m.Groups[1].Value : rest;
                    ListViewItem item = new ListViewItem(line.Substring(0, sep).Trim());
                    item.SubItems.Add(password);
                    item.SubItems.Add(m.Success ? m.Groups[2].Value.ToLowerInvariant() : "pro");
                    item.Tag = password;
                    lvUsers.Items.Add(item);
                }
            });
        }

        void SaveUser()
        {
            string name = txtUser.Text.Trim(), pass = txtPass.Text.Trim();
            if (name.Length == 0 || pass.Length == 0 || name.Contains(":") || name.StartsWith("#") || pass.Contains(":"))
            {
                Warn("Enter a username and a password without ':' (the username cannot start with '#').");
                return;
            }
            if (!TryFile("save users.txt", delegate
            {
                List<string> lines = ReadLines(UsersFile);
                int i = lines.FindIndex(l => IsKey(l, name));
                if (i < 0) lines.Add(name + ":" + pass);
                else
                {
                    // Keep the tier and today's quota; only the password changes.
                    Match m = UserRest.Match(lines[i].Substring(lines[i].IndexOf(':') + 1).Trim());
                    string tail = m.Success ? lines[i].Substring(lines[i].IndexOf(':') + 1).Trim().Substring(m.Groups[1].Length) : "";
                    lines[i] = lines[i].Split(':')[0].Trim() + ":" + pass + tail;
                }
                WriteLines(UsersFile, lines);
            })) return;
            AppendLog("SYSTEM", "Saved user account: " + name);
            LoadUsers();
        }

        void DeleteUser()
        {
            if (lvUsers.SelectedItems.Count == 0) return;
            string name = lvUsers.SelectedItems[0].Text;
            if (!Confirm("Remove user '" + name + "'?")) return;
            if (!TryFile("save users.txt", delegate
            {
                List<string> lines = ReadLines(UsersFile);
                lines.RemoveAll(l => IsKey(l, name));
                WriteLines(UsersFile, lines);
            })) return;
            AppendLog("SYSTEM", "Removed user account: " + name);
            LoadUsers();
        }

        // channels.txt: name[:pin[:owner]]
        void LoadChannels()
        {
            TryFile("read channels.txt", delegate
            {
                lvChannels.Items.Clear();
                foreach (string line in ReadLines(ChannelsFile))
                {
                    if (line.StartsWith("#")) continue;
                    string[] f = line.Split(':');
                    string pin = f.Length > 1 ? f[1].Trim() : "";
                    ListViewItem item = new ListViewItem(f[0].Trim());
                    item.SubItems.Add(pin.Length > 0 ? pin : "None (Open)");
                    item.Tag = pin;
                    lvChannels.Items.Add(item);
                }
            });
        }

        static bool IsFreeChannel(string name)
        {
            return FreeChannels.Any(c => c.Equals(name, StringComparison.OrdinalIgnoreCase));
        }

        void SaveChannel()
        {
            string name = txtChan.Text.Trim(), pin = txtPin.Text.Trim();
            if (name.Length == 0 || name.Length > 40 || pin.Length > 16 || name.StartsWith("#") || name.Contains(":") || pin.Contains(":"))
            {
                Warn("Channel name (up to 40) and PIN (up to 16) cannot contain ':', and the name cannot start with '#'.");
                return;
            }
            if (IsFreeChannel(name) && pin.Length > 0) { Warn("Alpha and Bravo are always open; they cannot have a PIN."); return; }
            if (!TryFile("save channels.txt", delegate
            {
                List<string> lines = ReadLines(ChannelsFile);
                int i = lines.FindIndex(l => IsKey(l, name));
                string[] old = i < 0 ? new string[0] : lines[i].Split(':');
                string owner = old.Length > 2 ? old[2].Trim() : "";
                string line = owner.Length > 0 ? name + ":" + pin + ":" + owner : pin.Length > 0 ? name + ":" + pin : name;
                if (i < 0) lines.Add(line); else lines[i] = line;
                WriteLines(ChannelsFile, lines);
            })) return;
            AppendLog("SYSTEM", "Saved always-active channel: " + name);
            LoadChannels();
        }

        void DeleteChannel()
        {
            if (lvChannels.SelectedItems.Count == 0) return;
            string name = lvChannels.SelectedItems[0].Text;
            if (IsFreeChannel(name)) { Warn("Alpha and Bravo are built in and cannot be removed."); return; }
            if (!Confirm("Remove channel '" + name + "'?")) return;
            if (!TryFile("save channels.txt", delegate
            {
                List<string> lines = ReadLines(ChannelsFile);
                lines.RemoveAll(l => IsKey(l, name));
                WriteLines(ChannelsFile, lines);
            })) return;
            AppendLog("SYSTEM", "Removed always-active channel: " + name);
            LoadChannels();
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
