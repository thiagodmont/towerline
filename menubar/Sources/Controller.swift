import AppKit

/// The icon in the menu bar, and its menu. It asks `towerline ls --json` what runs and waits: when Towerline's state
/// changes (its folder's `state.db` files), when the menu opens, and every 15 s.
final class Controller: NSObject, NSMenuDelegate {
  /// How to run towerline: its program, then any words before the command's (a script's runtime, in development).
  let towerline: [String]
  let folder: String
  let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
  let menu = NSMenu()
  var shown: Shown = .problem("Asking Towerline…")
  /// What the state files looked like when last asked: a change is the cue to ask again.
  var stamp = ""
  var asking = false
  var askAgain = false
  var lock: Int32 = -1

  init(towerline: [String], folder: String) {
    self.towerline = towerline
    self.folder = folder
  }

  /// Shows the icon, unless another already does for this folder: then this one quits.
  func start() {
    lock = open("\(folder)/menubar.lock", O_CREAT | O_RDWR | O_NOFOLLOW | O_CLOEXEC, 0o600)
    if lock < 0 || flock(lock, LOCK_EX | LOCK_NB) != 0 {
      FileHandle.standardError.write(Data("towerline-menubar: another icon is drawn for \(folder): leaving\n".utf8))
      exit(0)
    }
    FileHandle.standardError.write(Data("towerline-menubar: drawing for \(folder) (pid \(getpid()))\n".utf8))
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
    let command = towerline + ["ls", "--json"]
    DispatchQueue.global(qos: .utility).async {
      let answer = run(command)
      let next: Shown =
        answer.code == 0
        ? shownOf(answer.out)
        : .problem("towerline ls failed: \(printable(answer.err.isEmpty ? "exit \(answer.code)" : answer.err))")
      DispatchQueue.main.async {
        self.shown = next
        self.asking = false
        self.draw()
        if self.askAgain {
          self.askAgain = false
          self.ask()
        }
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
    for entry in entries(of: shown, now: Date().timeIntervalSince1970 * 1000) {
      switch entry {
      case .info(let text):
        let line = NSMenuItem(title: text, action: nil, keyEquivalent: "")
        line.isEnabled = false
        menu.addItem(line)
      case .separator:
        menu.addItem(.separator())
      case .quit:
        menu.addItem(withTitle: "Quit Towerline's menu bar icon", action: #selector(quit), keyEquivalent: "q").target =
          self
      case .job(let job):
        let line = NSMenuItem(title: job.title, action: nil, keyEquivalent: "")
        let title = NSMutableAttributedString(string: job.title, attributes: [.font: NSFont.menuFont(ofSize: 0)])
        title.append(
          NSAttributedString(
            string: "\n\(job.detail)",
            attributes: [
              .font: NSFont.menuFont(ofSize: NSFont.smallSystemFontSize),
              .foregroundColor: NSColor.secondaryLabelColor,
            ]))
        line.attributedTitle = title
        line.submenu = actions(for: job)
        menu.addItem(line)
      }
    }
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
    }
  }

  @objc func cancel(_ sender: NSMenuItem) {
    guard let job = sender.representedObject as? JobRow else { return }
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
      _ = run(command)
      DispatchQueue.main.async { self.ask() }
    }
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


/// Runs a program to its end: its exit code and output. Never through a shell: `command` is its words.
func run(_ command: [String]) -> (code: Int32, out: Data, err: String) {
  let process = Process()
  process.executableURL = URL(fileURLWithPath: command[0])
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
  let data = out.fileHandleForReading.readDataToEndOfFile()
  let said = err.fileHandleForReading.readDataToEndOfFile()
  process.waitUntilExit()
  let text = String(decoding: said, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
  return (process.terminationStatus, data, text.split(separator: "\n").last.map(String.init) ?? "")
}
