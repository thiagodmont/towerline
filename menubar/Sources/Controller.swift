import AppKit

/// The icon in the menu bar, and its menu. It asks `towerline ls --json` what runs and waits: when Towerline's state
/// changes (its folder's `state.db` files), when the menu opens, and every 15 s.
final class Controller: NSObject, NSMenuDelegate {
  /// How to run towerline: its program, then any words before the command's (a script's runtime, in development).
  let towerline: [String]
  let folder: String
  /** The version of the Towerline that started it, for `menubar.json`. */
  let version: String
  /// The icon it is started in place of (its pid): stopped once this one runs.
  let replacing: Int32?
  let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
  let menu = NSMenu()
  var shown: Shown = .problem("Asking Towerline…")
  /// Since when the agent has been asked with no answer (ms since the epoch); nil while it answers.
  var unansweredSince: Double?
  /// What the state files looked like when last asked: a change is the cue to ask again.
  var stamp = ""
  var asking = false
  var askAgain = false
  /// Whether it is giving way to another version's icon, and the versions it couldn't (not tried again).
  var givingWay = false
  var couldntFor = Set<String>()
  var lock: Int32 = -1

  init(towerline: [String], folder: String, version: String, replacing: Int32? = nil) {
    self.towerline = towerline
    self.folder = folder
    self.version = version
    self.replacing = replacing
  }

  /// Shows the icon, unless another already does for this folder: then this one quits. The one that draws says so
  /// in `menubar.json` (its pid, version and program): `towerline menu` waits for that, and `--stop` stops it.
  func start() {
    lock = open("\(folder)/menubar.lock", O_CREAT | O_RDWR | O_NOFOLLOW | O_CLOEXEC, 0o600)
    if lock < 0 {
      say("can't open \(folder)/menubar.lock: \(String(cString: strerror(errno)))")
      exit(1)
    }
    if let old = replacing {
      // It runs: the icon it replaces can go, if it hasn't (that pid still a menu bar helper's, not another process's
      // since), and this one takes the lock once it has (10 s at most).
      var held = flock(lock, LOCK_EX | LOCK_NB) == 0
      if !held && isMenuBarHelper(old) { kill(old, SIGTERM) }
      for _ in 0..<100 where !held {
        usleep(100_000)
        held = flock(lock, LOCK_EX | LOCK_NB) == 0
      }
      if !held {
        say("the icon it replaces (pid \(old)) didn't go: leaving")
        exit(1)
      }
    } else if flock(lock, LOCK_EX | LOCK_NB) != 0 {
      say("another icon is drawn for \(folder): leaving")
      exit(0)
    }
    let shown: [String: Any] = [
      "pid": Int(getpid()), "version": version, "path": Bundle.main.executablePath ?? CommandLine.arguments[0],
    ]
    do {
      // Written whole and put in place in one step (`.atomic`): never read half written, never through a link.
      try JSONSerialization.data(withJSONObject: shown).write(
        to: URL(fileURLWithPath: "\(folder)/menubar.json"), options: .atomic)
    } catch {
      say("can't write \(folder)/menubar.json: \(error.localizedDescription)")
      if replacing == nil { exit(1) }
      // The icon it replaced is gone: this one draws all the same (its menu quits it), rather than none at all. The
      // file, which names the one gone, goes too, so `towerline menu` doesn't take it for this one.
      unlink("\(folder)/menubar.json")
    }
    say("drawing for \(folder) (pid \(getpid()))")
    menu.delegate = self
    item.menu = menu
    draw()
    ask()
    Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { [weak self] _ in self?.watch() }
    Timer.scheduledTimer(withTimeInterval: 15, repeats: true) { [weak self] _ in self?.ask() }
  }

  /// Asks again when Towerline's state changed since it last did.
  func watch() {
    let now = ["state.db", "state.db-wal"].map { name -> String in
      let attributes = try? FileManager.default.attributesOfItem(atPath: "\(folder)/\(name)")
      let date = (attributes?[.modificationDate] as? Date)?.timeIntervalSince1970 ?? 0
      return "\(date):\(attributes?[.size] as? Int ?? -1)"
    }.joined(separator: ",")
    if now != stamp {
      stamp = now
      ask()
    }
  }

  /// Runs `towerline ls --json` off the main thread; one at a time, asked again after when asked meanwhile.
  func ask() {
    if asking {
      askAgain = true
      return
    }
    asking = true
    let asked = Date().timeIntervalSince1970 * 1000
    let command = towerline + ["ls", "--json"]
    DispatchQueue.global(qos: .utility).async {
      let answer = run(command)
      let next: Shown =
        answer.code == 0
        ? shownOf(answer.out)
        : .problem("towerline ls failed: \(printable(answer.err.isEmpty ? "exit \(answer.code)" : answer.err))")
      let other = answer.code == 0 ? answeredBy(answer.out).flatMap { $0 == self.version ? nil : $0 } : nil
      DispatchQueue.main.async {
        if let other { self.giveWay(to: other) }
        self.shown = next
        if case .view(let view) = next, view.unanswered == true {
          self.unansweredSince = self.unansweredSince ?? asked
        } else {
          self.unansweredSince = nil
        }
        self.asking = false
        self.draw()
        if self.askAgain {
          self.askAgain = false
          self.ask()
        }
      }
    }
  }

  /// Another version of Towerline answers (it was upgraded): its `towerline menu` puts its own icon in this one's place,
  /// stopping this one. When it can't, this one goes on drawing and says so in its log; it tries again only once
  /// another version answers.
  func giveWay(to other: String) {
    if givingWay || couldntFor.contains(other) { return }
    givingWay = true
    say("Towerline \(printable(other)) answers, not \(version): giving way to its icon (towerline menu)")
    let command = towerline + ["menu"]
    DispatchQueue.global(qos: .utility).async {
      let code = runToLog(command)
      DispatchQueue.main.async {
        // Still here: it didn't stop this one.
        say(
          "still drawing: towerline menu ended with \(code) (above); `towerline menu --stop`, then `towerline menu`, "
            + "puts Towerline \(printable(other))'s icon in")
        self.couldntFor.insert(other)
        self.givingWay = false
      }
    }
  }

  func draw() {
    guard let button = item.button else { return }
    let problem: Bool
    if case .problem = shown { problem = true } else { problem = false }
    let label = iconLabel(shown)
    let image = NSImage(
      systemSymbolName: problem ? "exclamationmark.triangle" : "square.stack.3d.up", accessibilityDescription: label)
    image?.isTemplate = true
    button.image = image
    button.imagePosition = .imageLeading
    button.title = iconText(shown).map { " \($0)" } ?? ""
    button.toolTip = label
    button.setAccessibilityLabel(label)
    if menu.highlightedItem == nil { build() }
  }

  /// The menu, made again from what is shown: its times are as of now.
  func build() {
    menu.removeAllItems()
    for entry in entries(of: shown, now: Date().timeIntervalSince1970 * 1000, unansweredSince: unansweredSince) {
      switch entry {
      case .info(let text):
        let line = NSMenuItem(title: text, action: nil, keyEquivalent: "")
        line.isEnabled = false
        menu.addItem(line)
      case .separator:
        menu.addItem(.separator())
      case .copy(let command):
        let line = menu.addItem(withTitle: "Copy \(command)", action: #selector(copyCommand(_:)), keyEquivalent: "")
        line.target = self
        line.representedObject = command
      case .settings:
        menu.addItem(withTitle: settingsTitle, action: #selector(openSettings), keyEquivalent: "").target = self
      case .dashboard:
        menu.addItem(withTitle: "Open dashboard", action: #selector(openDashboard), keyEquivalent: "d").target = self
      case .quit:
        menu.addItem(withTitle: "Quit Towerline's menu bar icon", action: #selector(quit), keyEquivalent: "q").target =
          self
      case .job(let job):
        menu.addItem(twoLines(job.title, job.detail, actions(for: job)))
      case .standby(let row):
        menu.addItem(twoLines(row.title, row.detail, actions(for: row)))
      case .more(let count):
        menu.addItem(withTitle: "\(count) more on the dashboard", action: #selector(openDashboard), keyEquivalent: "")
          .target = self
      }
    }
  }

  /// A row of two lines, the second small, with its own menu.
  func twoLines(_ first: String, _ second: String, _ submenu: NSMenu) -> NSMenuItem {
    let line = NSMenuItem(title: first, action: nil, keyEquivalent: "")
    let title = NSMutableAttributedString(string: first, attributes: [.font: NSFont.menuFont(ofSize: 0)])
    title.append(
      NSAttributedString(
        string: "\n\(second)",
        attributes: [
          .font: NSFont.menuFont(ofSize: NSFont.smallSystemFontSize),
          .foregroundColor: NSColor.secondaryLabelColor,
        ]))
    line.attributedTitle = title
    line.submenu = submenu
    return line
  }

  func actions(for standby: StandbyRow) -> NSMenu {
    let submenu = NSMenu()
    if standby.lent {
      submenu.addItem(withTitle: takesBack, action: #selector(takeBack), keyEquivalent: "").target = self
    }
    let pause = NSMenuItem(title: standby.pauses, action: #selector(pauseStandby(_:)), keyEquivalent: "")
    pause.target = self
    pause.representedObject = standby
    submenu.addItem(pause)
    submenu.addItem(withTitle: standbyShown, action: #selector(showStandby), keyEquivalent: "").target = self
    return submenu
  }

  func actions(for job: JobRow) -> NSMenu {
    let submenu = NSMenu()
    let log = NSMenuItem(title: "Open its log", action: #selector(openLog(_:)), keyEquivalent: "")
    log.target = self
    log.representedObject = job.log.map { Box($0) }
    if let place = job.log, case .file(let path) = place, !FileManager.default.fileExists(atPath: path) {
      log.title = "Its log isn't there"
      log.action = nil
    } else if job.log == nil {
      log.title = "No log (towerline run --log keeps one)"
      log.action = nil
    }
    submenu.addItem(log)
    if let again = job.again {
      let line = NSMenuItem(title: "Run again on \(again)", action: #selector(runAgain(_:)), keyEquivalent: "")
      line.target = self
      line.representedObject = job
      submenu.addItem(line)
    }
    if job.ended { return submenu }
    let cancel = NSMenuItem(title: job.running ? "Cancel…" : "Cancel", action: #selector(cancel(_:)), keyEquivalent: "")
    cancel.target = self
    cancel.representedObject = job
    submenu.addItem(cancel)
    return submenu
  }

  func menuWillOpen(_ menu: NSMenu) {
    build()
    ask()
  }

  @objc func openLog(_ sender: NSMenuItem) {
    guard let place = (sender.representedObject as? Box<LogPlace>)?.value else { return }
    switch place {
    // In a text editor, never by what the file's name says it is (an app, a script).
    case .file(let path): DispatchQueue.global().async { _ = run(["/usr/bin/open", "-t", path]) }
    case .page(let url): NSWorkspace.shared.open(url)
    case .router(let id): openRoutersLog(id)
    }
  }

  /// A log that the router keeps: brought as `towerline logs` says it, into a file of this user's alone.
  func openRoutersLog(_ id: String) {
    let command = towerline + ["logs", id]
    DispatchQueue.global(qos: .userInitiated).async {
      let answer = run(command)
      var why = answer.code == 0 ? nil : answer.err.isEmpty ? "towerline logs ended with \(answer.code)" : answer.err
      if why == nil {
        do {
          let logs = FileManager.default.temporaryDirectory.appendingPathComponent("towerline-logs-\(getpid())")
          try FileManager.default.createDirectory(
            at: logs, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
          let file = logs.appendingPathComponent("\(id).log")
          try answer.out.write(to: file, options: .atomic)
          let opened = run(["/usr/bin/open", "-t", file.path])
          if opened.code != 0 { why = opened.err }
        } catch {
          why = error.localizedDescription
        }
      }
      if let why { self.tell("Its log didn't open", why) }
    }
  }

  /// Runs a job again, as `towerline rerun` does: where it may run, by its project's own rules.
  @objc func runAgain(_ sender: NSMenuItem) {
    guard let job = sender.representedObject as? JobRow else { return }
    let command = towerline + ["rerun", job.id]
    let folder = folder
    DispatchQueue.global(qos: .userInitiated).async {
      let answer = run(command, in: folder)
      DispatchQueue.main.async { self.ask() }
      if answer.code == 0 { return }
      self.tell("\(job.title) isn't run again", answer.err.isEmpty ? "towerline rerun ended with \(answer.code)" : answer.err)
    }
  }

  /// Has the standby take over no more, or again: `towerline router pause`, or `resume`.
  @objc func pauseStandby(_ sender: NSMenuItem) {
    guard let standby = sender.representedObject as? StandbyRow else { return }
    let what = standby.paused ? "resume" : "pause"
    let command = towerline + ["router", what]
    DispatchQueue.global(qos: .userInitiated).async {
      let answer = run(command)
      DispatchQueue.main.async { self.ask() }
      if answer.code == 0 { return }
      self.tell(
        "The standby \(standby.paused ? "may still be paused" : "may still take over")",
        answer.err.isEmpty ? "towerline router \(what) ended with \(answer.code)" : answer.err)
    }
  }

  /// Takes the pushes back that were handed over to the standby: `towerline router take-back`.
  @objc func takeBack() {
    let command = towerline + ["router", "take-back"]
    DispatchQueue.global(qos: .userInitiated).async {
      let answer = run(command)
      DispatchQueue.main.async { self.ask() }
      if answer.code == 0 { return }
      self.tell(
        "Your pushes may still be the standby's",
        answer.err.isEmpty ? "towerline router take-back ended with \(answer.code)" : answer.err)
    }
  }

  @objc func copyCommand(_ sender: NSMenuItem) {
    guard let command = sender.representedObject as? String else { return }
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(command, forType: .string)
  }

  @objc func openSettings() {
    if let settings = URL(string: foldersSettings) { NSWorkspace.shared.open(settings) }
  }

  /// Says why something wasn't done, in an alert, from any thread; with the address to open by hand, if there is one.
  func tell(_ what: String, _ why: String, _ address: String = "") {
    DispatchQueue.main.async {
      let alert = NSAlert()
      alert.messageText = what
      alert.informativeText = printable(why, max: 300) + (address.isEmpty ? "" : "\n\n\(printable(address, max: 300))")
      NSApp.activate(ignoringOtherApps: true)
      alert.runModal()
    }
  }

  /// The dashboard in the browser: `towerline dashboard` asks the agent for it and opens it. When it can't (it failed,
  /// or it said something: it couldn't start the browser), it says why, with the address to open by hand.
  @objc func openDashboard() { opensDashboard() }

  /// The standby has its place on the page of the machines.
  @objc func showStandby() { opensDashboard("machines") }

  func opensDashboard(_ page: String...) {
    // Never starting an agent: the menu starts none, and what it shows may be older than the agent's leaving.
    let command = towerline + ["dashboard"] + page + ["--no-start"]
    DispatchQueue.global(qos: .userInitiated).async {
      let answer = run(command)
      if answer.code == 0 && answer.err.isEmpty { return }
      let address = String(decoding: answer.out, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
      let why = answer.err.isEmpty ? "towerline dashboard ended with \(answer.code)" : answer.err
      self.tell("The dashboard didn't open", why, address)
    }
  }

  @objc func cancel(_ sender: NSMenuItem) {
    guard let picked = sender.representedObject as? JobRow else { return }
    // As it is now, not as it was when the menu was made: one that started meanwhile is asked about too.
    let job = current(picked)
    if job.running {
      let alert = NSAlert()
      alert.messageText = "Cancel \(job.title)?"
      alert.informativeText = "It is \(job.detail). Its command is stopped, and the job ends canceled."
      // Return keeps it running: a slip of the hand doesn't stop a long job.
      alert.addButton(withTitle: "Don't cancel")
      alert.addButton(withTitle: "Cancel it").hasDestructiveAction = true
      NSApp.activate(ignoringOtherApps: true)
      if alert.runModal() != .alertSecondButtonReturn { return }
    }
    let command = towerline + ["cancel", job.id]
    DispatchQueue.global(qos: .userInitiated).async {
      let answer = run(command)
      DispatchQueue.main.async {
        self.ask()
        // Not canceled (still stopping, ended otherwise, gone, or towerline failed): say what it said. How it ended is
        // its answer's last line; why it failed, its last message.
        if answer.code != 0 {
          let outcome = String(decoding: answer.out, as: UTF8.self)
            .split(separator: "\n").last.map(String.init) ?? ""
          let said = !outcome.isEmpty ? outcome : !answer.err.isEmpty ? answer.err : "towerline cancel ended with \(answer.code)"
          self.tell("\(job.title) wasn't canceled", said)
        }
      }
    }
  }

  /// The job as the latest answer shows it; as it was, when it is gone from it.
  func current(_ job: JobRow) -> JobRow {
    guard case .view(let view) = shown else { return job }
    let now = Date().timeIntervalSince1970 * 1000
    for target in view.targets {
      if let found = (target.running + target.queued).first(where: { $0.id == job.id }) { return row(found, now: now) }
    }
    guard let pushed = view.pushed, let found = pushed.jobs.first(where: { $0.id == job.id }) else { return job }
    return pushedRow(found, router: pushed.router, now: now)
  }

  @objc func quit() {
    NSApp.terminate(nil)
  }
}

/// A Swift value an NSMenuItem can carry.
final class Box<T>: NSObject {
  let value: T
  init(_ value: T) { self.value = value }
}


func say(_ text: String) {
  FileHandle.standardError.write(Data("towerline-menubar: \(text)\n".utf8))
}

/// Whether a process is a menu bar helper: its program's name is this one's.
func isMenuBarHelper(_ pid: Int32) -> Bool {
  guard let name = programName(pid) else { return false }
  return name == programName(getpid())
}

/// A process's program, by name, as the system keeps it while it runs. Not by its path (`proc_pidpath`), which is
/// gone once its file is: an upgrade deletes the old version's while its icon still draws.
func programName(_ pid: Int32) -> String? {
  var name = [CChar](repeating: 0, count: 256)
  return proc_name(pid, &name, UInt32(name.count)) > 0 ? String(cString: name) : nil
}

/// Runs a program to its end, its output to this one's log (never a pipe: it outlives this one when it stops it), and
/// says its exit code.
func runToLog(_ command: [String]) -> Int32 {
  let process = Process()
  process.executableURL = URL(fileURLWithPath: command[0])
  process.arguments = Array(command.dropFirst())
  process.standardInput = FileHandle.nullDevice
  process.standardOutput = FileHandle.standardError
  process.standardError = FileHandle.standardError
  do {
    try process.run()
  } catch {
    say("can't run \(command[0]): \(error.localizedDescription)")
    return 127
  }
  process.waitUntilExit()
  return process.terminationStatus
}

/// Runs a program to its end: its exit code and output. Never through a shell: `command` is its words.
func run(_ command: [String], in folder: String? = nil) -> (code: Int32, out: Data, err: String) {
  let process = Process()
  process.executableURL = URL(fileURLWithPath: command[0])
  if let folder { process.currentDirectoryURL = URL(fileURLWithPath: folder) }
  process.arguments = Array(command.dropFirst())
  let out = Pipe()
  let err = Pipe()
  process.standardOutput = out
  process.standardError = err
  process.standardInput = FileHandle.nullDevice
  do {
    try process.run()
  } catch {
    return (127, Data(), "can't run \(command[0]): \(error.localizedDescription)")
  }
  // Both read at once: a program that fills one while the other is read to its end would wait forever.
  var said = Data()
  let group = DispatchGroup()
  group.enter()
  DispatchQueue.global().async {
    said = err.fileHandleForReading.readDataToEndOfFile()
    group.leave()
  }
  let data = out.fileHandleForReading.readDataToEndOfFile()
  group.wait()
  process.waitUntilExit()
  let text = String(decoding: said, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
  return (process.terminationStatus, data, text.split(separator: "\n").last.map(String.init) ?? "")
}
