import Foundation

/// The `towerline ls --json` schema this helper draws. Another is a Towerline it doesn't know: it says so rather than
/// draw that wrong.
let knownSchema = 1

/// What `towerline ls --json` says (src/views.ts, `LsView`): what runs and waits, by target. Fields added after schema
/// 1 came out are optional, so an older Towerline is drawn too.
struct LsView: Decodable {
  let schema: Int
  let agent: Agent?
  let running: Int
  let queued: Int
  let targets: [Target]
  /// The jobs that ended lately, newest first; nil from a Towerline before they were said.
  let recent: [Recent]?

  struct Agent: Decodable {
    let pid: Int
    let version: String
  }

  struct Target: Decodable {
    let name: String
    let slots: Int?
    let used: Int
    let running: [Job]
    let queued: [Job]
  }

  struct Job: Decodable {
    let id: String
    let project: String
    let name: String
    let state: String
    let target: String?
    /// The machine that runs it, by name, when its target is `machine` (nil from a Towerline before 0.18.0).
    let machine: String?
    /// Where it may run, in the order it prefers (nil from a Towerline that didn't say).
    let targets: [String]?
    /// How many slots it takes: with 0, none of this machine's (nil from a Towerline that didn't say).
    let weight: Int?
    /// Since when it is in its state (ms since the epoch).
    let since: Double
    /// A queued job's place in its target's line.
    let position: Int?
    /// Where its log is: a file's path or a URL; nil without one (and from a Towerline before `run --log`).
    let log: String?
    /// The branch it was run for; nil without one (and from a Towerline before 0.3.0).
    let branch: String?
    /// The pull request it was run for, once known.
    let pr: PullRequest?
    /// The lock a queued job waits for, and who has it; nil when it waits for a slot (and from a Towerline before locks).
    let waitsFor: WaitsFor?
    /// Its usual time, and about when it ends (running) or starts (waiting), in ms; nil without one.
    let usualMs: Double?
    let endsAt: Double?
    let startsAt: Double?
  }

  /// A job that ended lately.
  struct Recent: Decodable {
    let id: String
    let project: String
    let name: String
    let state: String
    let exitCode: Int?
    let replacedBy: String?
    let endedAt: Double
    let ranMs: Double?
    let log: String?
  }

  struct PullRequest: Decodable {
    let number: Int
    let url: String?
  }

  struct WaitsFor: Decodable {
    let lock: String
    /// The target it needs the lock on, when it is for that one only (nil for any, and from a Towerline before 0.26.0).
    let on: String?
    let job: Ahead
  }

  /// The job that holds a lock (running) or will have it first (waiting).
  struct Ahead: Decodable {
    let project: String
    let name: String
    let state: String
  }
}

/// What the helper has to draw: the view, or why there is none.
enum Shown {
  case view(LsView)
  case problem(String)
}

/// Reads `towerline ls --json`'s answer: a view of the schema this helper knows, or what is wrong.
func shownOf(_ data: Data) -> Shown {
  struct Schema: Decodable { let schema: Int }
  guard let schema = try? JSONDecoder().decode(Schema.self, from: data) else {
    return .problem("towerline ls --json said something that isn't its answer")
  }
  guard schema.schema == knownSchema else {
    return .problem("This Towerline is newer than its menu bar icon: run `towerline menu` again")
  }
  do {
    return .view(try JSONDecoder().decode(LsView.self, from: data))
  } catch {
    return .problem("towerline ls --json said something this icon can't read")
  }
}

/// The version of the Towerline that answered (`towerline` in `ls --json`), whatever its schema: an icon of another
/// version gives way to that one's. Nil from a Towerline before it said it (0.7.1).
func answeredBy(_ data: Data) -> String? {
  struct Said: Decodable {
    struct Towerline: Decodable { let version: String }
    let towerline: Towerline?
  }
  return (try? JSONDecoder().decode(Said.self, from: data))?.towerline?.version
}

/// Where a job's log can be opened: a file, opened in a text editor, or an https page. Anything else isn't opened.
enum LogPlace: Equatable {
  case file(String)
  case page(URL)
}

func logPlace(_ log: String?) -> LogPlace? {
  guard let log else { return nil }
  if log.hasPrefix("/") { return .file(log) }
  if let url = URL(string: log), url.scheme == "https" { return .page(url) }
  return nil
}

/// One row of the menu, before AppKit: the same list makes the menu and `--describe`'s text.
enum Entry {
  /// A line that does nothing.
  case info(String)
  case job(JobRow)
  case separator
  /// Opens the dashboard in the browser (`towerline dashboard`): only while an agent runs, as the menu starts none.
  case dashboard
  case quit
}

struct JobRow {
  let id: String
  let title: String
  let detail: String
  let running: Bool
  let log: LogPlace?
  /// A job that ended: its log only, nothing to cancel.
  var ended = false
}

/// What is beside the icon: how many run, then how many wait ("2", "2·3"); nothing when nothing runs or waits.
func iconText(_ shown: Shown) -> String? {
  guard case .view(let view) = shown, view.running + view.queued > 0 else { return nil }
  return view.queued == 0 ? "\(view.running)" : "\(view.running)·\(view.queued)"
}

/// What VoiceOver says, and the tooltip.
func iconLabel(_ shown: Shown) -> String {
  switch shown {
  case .problem(let why): return "Towerline: \(why)"
  case .view(let view):
    if view.agent == nil { return "Towerline: no agent runs" }
    if view.running + view.queued == 0 { return "Towerline: nothing runs or waits" }
    return "Towerline: \(view.running) running, \(view.queued) waiting"
  }
}

/// The menu for what is shown, at `now` (ms since the epoch): each target with its jobs, the dashboard, then Quit.
func entries(of shown: Shown, now: Double) -> [Entry] {
  var list: [Entry] = []
  switch shown {
  case .problem(let why):
    list.append(.info(why))
  case .view(let view):
    guard let agent = view.agent else {
      list.append(.info("No agent runs: nothing runs or waits"))
      break
    }
    list.append(.info("Towerline \(printable(agent.version))"))
    // The user's machines are one target, as `towerline ls` has it: this one's slots, then its jobs and the others'.
    let others = view.targets.first { $0.name == "machine" }
    let isHere = view.targets.contains { $0.name == "local" }
    for target in view.targets where !(isHere && target.name == "machine") {
      // A cloud target with nothing on it: `towerline ls` says its room, the menu only what runs or waits.
      if target.name != "local" && target.running.isEmpty && target.queued.isEmpty { continue }
      list.append(.separator)
      let theirs = target.name == "local" ? others : nil
      let slots = target.slots.map { $0 == 0 ? ": no slots" : ": \(target.used) of \($0) slot\($0 == 1 ? "" : "s") in use" } ?? ""
      let elsewhere = theirs?.running.count ?? 0
      let more = elsewhere == 0 ? "" : ", \(elsewhere) job\(elsewhere == 1 ? "" : "s") on your other machines"
      list.append(.info("\(printable(target.name))\(slots)\(more)"))
      let jobs = target.running + (theirs?.running ?? []) + target.queued + (theirs?.queued ?? [])
      if jobs.isEmpty { list.append(.info("Nothing runs or waits")) }
      for job in jobs { list.append(.job(row(job, now: now))) }
    }
    if let recent = view.recent, !recent.isEmpty {
      list.append(.separator)
      list.append(.info("Lately"))
      for job in recent { list.append(.job(endedRow(job, now: now))) }
    }
    list.append(.separator)
    list.append(.dashboard)
  }
  list.append(.separator)
  list.append(.quit)
  return list
}

func row(_ job: LsView.Job, now: Double) -> JobRow {
  let running = job.state == "running"
  let time = duration(now - job.since)
  let noSlot = job.weight == 0 && (job.target ?? job.targets?.first) == "local" ? ", takes no slot" : ""
  let detail =
    running
    ? "running for \(time)\((job.machine ?? job.target).map { " on \(printable($0))" } ?? "")\(estimate(job, now: now))\(noSlot)"
    : "waiting for \(time)\(estimate(job, now: now))\(noSlot)\(job.position.map { ", \(ordinal($0)) in line" } ?? "")\(job.targets?.first == "machine" ? " for another of your machines" : "")\(job.waitsFor.map(lockWait) ?? "")"
  let madeFor = [job.branch.map { printable($0, max: 40) }, job.pr.map { "#\($0.number)" }].compactMap { $0 }
  return JobRow(
    id: job.id, title: "\(printable(job.project)) › \(printable(job.name))",
    detail: madeFor.isEmpty ? detail : "\(detail) · \(madeFor.joined(separator: " "))", running: running,
    log: logPlace(job.log))
}

/// What a job's usual time says now, as the CLI says it: ", about 4 min left", ", starts in about 3 min", or nothing.
func estimate(_ job: LsView.Job, now: Double) -> String {
  if job.state == "running" {
    guard let ends = job.endsAt, let usual = job.usualMs else { return "" }
    return ends > now ? ", about \(about(ends - now)) left" : ", longer than usual (\(duration(usual)))"
  }
  guard let starts = job.startsAt else { return "" }
  return starts > now ? ", starts in about \(about(starts - now))" : ", starts about now"
}

/// A job that ended lately: how, how long ago, and how long it ran.
func endedRow(_ job: LsView.Recent, now: Double) -> JobRow {
  let how: String
  switch job.state {
  case "failed": how = job.exitCode.map { "failed (exit \($0))" } ?? "failed"
  case "canceled": how = job.replacedBy == nil ? "canceled" : "replaced"
  default: how = printable(job.state, max: 20)
  }
  let ran = job.ranMs.map { ", ran \(duration($0))" } ?? ""
  return JobRow(
    id: job.id, title: "\(printable(job.project)) › \(printable(job.name))",
    detail: "\(how) \(about(now - job.endedAt)) ago\(ran)", running: false, log: logPlace(job.log), ended: true)
}

/// A while, in a few words, as the CLI says it: "40 s", "12 min", "5 h", "3 d".
func about(_ ms: Double) -> String {
  let s = Int((max(0, ms) / 1000).rounded())
  if s < 60 { return "\(s) s" }
  if s < 3600 { return "\(s / 60) min" }
  if s < 48 * 3600 { return "\(s / 3600) h" }
  return "\(s / 86400) d"
}

/// The lock a waiting job waits for, in words: ", for the lock port:8787, held by web › e2e".
func lockWait(_ wait: LsView.WaitsFor) -> String {
  let by = wait.job.state == "running" ? "held by" : "after"
  return ", for the lock \(printable(wait.lock))\(wait.on.map { " on \(printable($0))" } ?? ""), \(by) \(printable(wait.job.project)) › \(printable(wait.job.name))"
}

/// Another program's words, safe to show: control characters (escapes, new lines) shown as `?`, and cut short.
func printable(_ text: String, max: Int = 80) -> String {
  let shown = String(
    String.UnicodeScalarView(
      text.unicodeScalars.map { scalar in
        (scalar.value < 0x20 || (0x7f...0x9f).contains(scalar.value)) ? "?" : scalar
      }))
  return shown.count > max ? "\(shown.prefix(max - 1))…" : shown
}

/// A time, in words, as the CLI says it: "45 s", "2 min 13 s".
func duration(_ ms: Double) -> String {
  let s = Int((max(0, ms) / 1000).rounded())
  return s < 60 ? "\(s) s" : "\(s / 60) min \(s % 60) s"
}

func ordinal(_ n: Int) -> String {
  let suffix: String
  switch (n % 100, n % 10) {
  case (11...13, _): suffix = "th"
  case (_, 1): suffix = "st"
  case (_, 2): suffix = "nd"
  case (_, 3): suffix = "rd"
  default: suffix = "th"
  }
  return "\(n)\(suffix)"
}

/// The menu as text: what `--describe` prints for menubar/test/describe.txt.
func describe(_ shown: Shown, now: Double) -> String {
  var out = ["icon: \(iconText(shown).map { "\"\($0)\"" } ?? "-") · \(iconLabel(shown))"]
  for entry in entries(of: shown, now: now) {
    switch entry {
    case .info(let text): out.append("  \(text)")
    case .separator: out.append("  ---")
    case .dashboard: out.append("  Open dashboard → towerline dashboard --no-start")
    case .quit: out.append("  Quit Towerline's menu bar icon")
    case .job(let job):
      out.append("  \(job.title)")
      out.append("      \(job.detail)")
      switch job.log {
      case .file(let path): out.append("      Open its log → open -t \(path)")
      case .page(let url): out.append("      Open its log → \(url.absoluteString)")
      case nil: out.append("      (no log)")
      }
      if !job.ended { out.append("      Cancel\(job.running ? "… (asks first)" : "") → towerline cancel \(job.id)") }
    }
  }
  return out.joined(separator: "\n")
}

/// `--describe NOW FILE…`: the menu of each `ls --json` answer in the files, at NOW (ms since the epoch).
func describeFiles(_ paths: [String], now: Double) throws -> String {
  try paths.map { path in
    let name = URL(fileURLWithPath: path).lastPathComponent
    let data = try Data(contentsOf: URL(fileURLWithPath: path))
    let upgrade = answeredBy(data).map {
      "\n  (answered by Towerline \(printable($0)): an icon of another version gives way → towerline menu)"
    }
    return "## \(name)\n\(describe(shownOf(data), now: now))\(upgrade ?? "")\n"
  }.joined(separator: "\n")
}
