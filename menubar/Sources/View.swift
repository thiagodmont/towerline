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
  /// True when an agent is there that doesn't answer: what runs and waits isn't known then (since 0.29.0).
  let unanswered: Bool?
  /// The folders the agent can't open, whose projects' branches wait (since 0.29.0).
  let folders: [Folder]?
  /// What was pushed from this machine, which its router runs: only on one that may push to it (since 0.30.0).
  let pushed: Pushed?
  /// This router's standby, and what it did while this machine was away: only once one is set up (since 0.32.0).
  let standby: Standby?
  let back: Back?

  struct Standby: Decodable {
    /// Whose it is: this machine, by its name; nil before 0.33.0.
    let of: String?
    /// Where it is ("Cloudflare"); nil when that isn't known.
    let on: String?
    /// Whether what is pushed is this machine's now.
    let takes: Bool
    let paused: Bool
    /// Since when it has the pushes though this machine is there, as asked; nil when not, and before 0.33.0.
    let lent: Double?
    /// Whether this machine goes on running jobs meanwhile, as where the standby is its router; nil before 0.34.0.
    let works: Bool?
    /// "ready", "preparing", "broken", "paused", "there" (it stands in for this machine) or "silent" (its starter is).
    let `is`: String
    let since: Double?
    let why: String?
    /// How many of its jobs run and wait, while it is there.
    let jobs: Jobs?
    /// For how many repositories its GitHub token isn't enough, and when that one ends.
    let short: Int
    let tokenEnds: Double?

    struct Jobs: Decodable {
      let running: Int
      let waiting: Int
    }
  }

  struct Back: Decodable {
    let since: Double
    let at: Double
    /// How many jobs of it ended, and the first few of them.
    let ended: Int
    let jobs: [Recent]
  }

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
    /// The jobs that runs are still to queue, for this target first (nil from a Towerline before 0.26.0).
    let toCome: [ToCome]?
  }

  /// A job to come: it holds nothing, has no log, and may still be skipped.
  struct ToCome: Decodable {
    let project: String
    let name: String
    /// The jobs it waits for.
    let after: [Named]
    struct Named: Decodable { let name: String }
  }

  struct Folder: Decodable {
    let projects: [String]
    /// Why the system refused it; nil while it doesn't answer at all.
    let refused: String?
  }

  struct Pushed: Decodable {
    let router: String
    /// Why the router can't be asked now: the lists are empty then.
    let why: String?
    let waiting: [Push]
    let jobs: [Job]
    let toCome: [ToCome]

    /// A push whose jobs aren't queued yet: its commit isn't on its remote so far.
    struct Push: Decodable {
      let project: String
      let what: String
      let commit: String
      let at: Double
    }

    struct ToCome: Decodable {
      let project: String
      let name: String
      let after: [String]
    }

    struct Job: Decodable {
      let id: String
      let project: String
      let name: String
      let branch: String?
      let pr: PullRequest?
      let state: String
      let target: String?
      let machine: String?
      let createdAt: Double
      let startedAt: Double?
      let endedAt: Double?
      let exitCode: Int?
      let replacedBy: String?
      let usualMs: Double?
      let log: Log
    }

    /// Where its log is: an address, when a provider has it; else whether the router keeps it.
    enum Log: Decodable {
      case at(String)
      case kept(Bool)
      init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer()
        if let kept = try? value.decode(Bool.self) { self = .kept(kept) } else { self = .at(try value.decode(String.self)) }
      }
    }
  }

  struct Job: Decodable {
    let id: String
    let project: String
    let name: String
    let state: String
    let target: String?
    /// The machine that runs it, by name, when its target is `machine` (nil from a Towerline before 0.18.0).
    let machine: String?
    /// The one machine that it is for, by name; nil for any (and from a Towerline before 0.34.0).
    let onMachine: String?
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
    /// The targets a click may run it on again; nil when none may (and from a Towerline before 0.31.0).
    let again: [String]?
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

/// Where a job's log can be opened: a file, opened in a text editor, an https page, or the router that keeps it, which
/// `towerline logs` asks. Anything else isn't opened.
enum LogPlace: Equatable {
  case file(String)
  case page(URL)
  case router(id: String)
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
  /// Whose what is pushed is, and how the standby is: to pause it, or to see it on the dashboard.
  case standby(StandbyRow)
  /// So many more jobs, which the dashboard shows.
  case more(Int)
  case separator
  /// Copies a command, for a terminal: what the menu can't say itself.
  case copy(String)
  /// Opens the system's settings where a folder is allowed.
  case settings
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
  /// A job that ended: its log, and to run it again when it may; nothing to cancel.
  var ended = false
  /// Where it may run again by a click, by name: "Instabox", "Local or GitHub".
  var again: String? = nil
}

struct StandbyRow {
  let title: String
  let detail: String
  let paused: Bool
  /// Whether the pushes were handed over for now, so that a click takes them back. Where the standby is the router for good, who
  /// is to be is chosen on the dashboard.
  let lent: Bool
  /// What a click does: each undoes the other, so neither asks first.
  var pauses: String { paused ? "Resume the standby" : "Pause the standby" }
}
let standbyShown = "Show it on the dashboard"
let takesBack = "Take them back"

/// The page of the system's settings where a program is allowed a folder.
let settingsTitle = "Open Privacy & Security › Files and Folders"
let foldersSettings = "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_FilesAndFolders"

/// What is beside the icon: how many run, then how many wait ("2", "2·3"); nothing when nothing runs or waits. Not
/// those to come, which hold no place, nor what the router runs. "?" when it isn't known.
func iconText(_ shown: Shown) -> String? {
  guard case .view(let view) = shown else { return nil }
  if view.unanswered == true { return "?" }
  guard view.running + view.queued > 0 else { return nil }
  return view.queued == 0 ? "\(view.running)" : "\(view.running)·\(view.queued)"
}

/// What VoiceOver says, and the tooltip.
func iconLabel(_ shown: Shown) -> String {
  switch shown {
  case .problem(let why): return "Towerline: \(why)"
  case .view(let view):
    if view.unanswered == true { return "Towerline: the agent doesn't answer, jobs may be running" }
    if view.agent == nil { return "Towerline: no agent runs" }
    if view.running + view.queued == 0 { return "Towerline: nothing runs or waits" }
    return "Towerline: \(view.running) running, \(view.queued) waiting"
  }
}

/// The menu for what is shown, at `now` (ms since the epoch): each target with its jobs, what was pushed from here, the
/// dashboard, then Quit. `unansweredSince`: since when the agent has been asked with no answer.
func entries(of shown: Shown, now: Double, unansweredSince: Double? = nil) -> [Entry] {
  var list: [Entry] = []
  switch shown {
  case .problem(let why):
    list.append(.info(why))
  case .view(let view):
    if view.unanswered == true {
      let asked = unansweredSince.map { "Asked for \(duration(now - $0)). " } ?? ""
      list.append(.info("The agent doesn't answer: jobs may be running"))
      list.append(.info("\(asked)On a very busy Mac it may take a moment"))
      list.append(.copy("towerline agent status"))
      break
    }
    guard let agent = view.agent else {
      list.append(.info("No agent runs: nothing runs or waits"))
      break
    }
    list.append(.info("Towerline \(printable(agent.version))"))
    let folders = view.folders ?? []
    for folder in folders { list.append(.info(closed(folder))) }
    if folders.contains(where: isMacOSs) { list.append(.settings) }
    if let standby = view.standby { list.append(.standby(standbyRow(standby, now: now))) }
    // The user's machines are one target, as `towerline ls` has it: this one's slots, then its jobs and the others'.
    let others = view.targets.first { $0.name == "machine" }
    let isHere = view.targets.contains { $0.name == "local" }
    for target in view.targets where !(isHere && target.name == "machine") {
      // A cloud target with nothing on it: `towerline ls` says its room, the menu only what runs or waits.
      let coming = target.toCome ?? []
      if target.name != "local" && target.running.isEmpty && target.queued.isEmpty && coming.isEmpty { continue }
      list.append(.separator)
      let theirs = target.name == "local" ? others : nil
      let slots = target.slots.map { $0 == 0 ? ": no slots" : ": \(target.used) of \($0) slot\($0 == 1 ? "" : "s") in use" } ?? ""
      let elsewhere = theirs?.running.count ?? 0
      let more = elsewhere == 0 ? "" : ", \(elsewhere) job\(elsewhere == 1 ? "" : "s") on your other machines"
      list.append(.info("\(printable(target.name))\(slots)\(more)"))
      let jobs = target.running + (theirs?.running ?? []) + target.queued + (theirs?.queued ?? [])
      let toCome = (coming + (theirs?.toCome ?? [])).map { ($0.project, $0.name, $0.after.map(\.name)) }
      if jobs.isEmpty && toCome.isEmpty { list.append(.info("Nothing runs or waits")) }
      for job in jobs { list.append(.job(row(job, now: now))) }
      list += toComeLines(toCome)
    }
    if let pushed = view.pushed { list += pushedLines(pushed, now: now) }
    if let back = view.back { list += backLines(back, of: machineName(view.standby), now: now) }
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

/// How many of the jobs that a standby ran are named: the dashboard has them all.
let namedBack = 3

/// This machine by its name, as the CLI says it with its standby.
func machineName(_ standby: LsView.Standby?) -> String {
  standby?.of.map { printable($0, max: 40) } ?? "this machine"
}

/// What the standby did while this machine was away: what didn't pass first, as the CLI has it.
func backLines(_ back: LsView.Back, of name: String, now: Double) -> [Entry] {
  var lines: [Entry] = [.separator, .info("While \(name) was away, for \(about(back.at - back.since))")]
  let named = back.jobs.prefix(namedBack)
  lines += named.map { .job(endedRow($0, now: now)) }
  if back.ended > named.count { lines.append(.more(back.ended - named.count)) }
  return lines
}

/// How long before a standby's GitHub token ends that is said, as in `towerline router`.
let tokenSoon: Double = 14 * 86_400_000

/// Whose what is pushed is now, and how the standby is.
func standbyRow(_ its: LsView.Standby, now: Double) -> StandbyRow {
  let name = machineName(its)
  let lent = its.lent != nil && its.works == false
  let place = its.on.map { " on \(printable($0, max: 40))" } ?? ""
  if !its.takes, its.is == "there", its.why == nil {
    let there = { "\(place.isEmpty ? "There" : "On \(place.dropFirst(4))") for \(about(now - $0))" }
    let detail: String
    if let lent = its.lent {
      detail = "\(there(lent)), as you asked\(its.jobs.map { ": \(jobsThere($0))" } ?? "")\(tokenText(its, now: now))"
    } else {
      let since = its.since.map { "\(there($0)). " } ?? ""
      detail = "\(since)\(its.of == nil ? "This machine" : name) takes them back in a minute\(tokenText(its, now: now))"
    }
    return StandbyRow(title: "Your pushes: the standby", detail: detail, paused: its.paused, lent: lent)
  }
  let why = its.why.map { printable($0) }
  // Lent to it, they are this machine's again only when its starter doesn't answer.
  let isLent = its.lent != nil && !its.takes && its.is != "silent"
  var how: String
  switch its.is {
  case "ready" where isLent: how = "it starts, as you asked"
  case "ready", "paused": how = its.is
  case "preparing": how = "not ready yet"
  case "broken": how = "can't start" + (why.map { ". \($0)" } ?? "")
  case "there": how = its.why == nil ? "it ends what it began" : "doesn't work" + (why.map { ": \($0)" } ?? "")
  case "silent": how = "doesn't answer" + (why.map { ": \($0)" } ?? "")
  default: how = printable(its.is, max: 20)
  }
  how += tokenText(its, now: now)
  let whose = its.takes ? name : "\(isLent ? "the standby" : name)\(its.is == "there" && isLent ? "" : ", in a moment")"
  return StandbyRow(title: "Your pushes: \(whose)", detail: "Standby\(place): \(how)", paused: its.paused, lent: lent)
}

/// What a standby does, as the CLI says it: "4 jobs run there, 2 wait".
func jobsThere(_ jobs: LsView.Standby.Jobs) -> String {
  func some(_ n: Int, _ does: String) -> String { n == 1 ? "1 job \(does)s there" : "\(n) jobs \(does) there" }
  if jobs.running == 0 { return jobs.waiting == 0 ? "nothing runs there" : some(jobs.waiting, "wait") }
  let waits = jobs.waiting == 0 ? "" : ", \(jobs.waiting) \(jobs.waiting == 1 ? "waits" : "wait")"
  return some(jobs.running, "run") + waits
}

/// What is wrong with a standby's GitHub token, or will be soon, after how that one is; nothing when it is good.
func tokenText(_ its: LsView.Standby, now: Double) -> String {
  if its.short > 0 {
    return ". Its GitHub token isn't enough for \(its.short) \(its.short == 1 ? "repository" : "repositories")"
  }
  guard let ends = its.tokenEnds, ends - now < tokenSoon else { return "" }
  return ". Its GitHub token \(ends > now ? "ends in \(about(ends - now))" : "has ended")"
}

/// How many jobs to come are named, of one target: a run may have dozens.
let namedToCome = 3

/// The jobs to come, in words, each with those it waits for: "To come: web › ci/e2e, after ci/test".
func toComeLines(_ jobs: [(project: String, name: String, after: [String])]) -> [Entry] {
  var lines: [Entry] = jobs.prefix(namedToCome).map { job in
    let after = job.after.isEmpty ? "" : ", after \(job.after.map { printable($0) }.joined(separator: ", "))"
    return .info("To come: \(printable(job.project)) › \(printable(job.name))\(after)")
  }
  if jobs.count > namedToCome { lines.append(.info("\(jobs.count - namedToCome) more to come")) }
  return lines
}

/// How long a pushed job that ended is shown, in ms, as in `towerline ls`.
let pushedShown: Double = 3_600_000

/// What was pushed from here, on its router: apart, as it takes none of this machine's slots. Nothing when nothing goes
/// on there, nor ended lately.
func pushedLines(_ pushed: LsView.Pushed, now: Double) -> [Entry] {
  let heading: [Entry] = [.separator, .info("Pushed from here, on \(printable(pushed.router))")]
  if let why = pushed.why {
    return heading + [.info("The router can't be asked now: \(printable(why)). Its jobs go on there")]
  }
  let going = pushed.jobs.filter { $0.endedAt == nil }
  let ended = pushed.jobs.filter { $0.endedAt.map { now - $0 < pushedShown } ?? false }
  var lines: [Entry] = pushed.waiting.map { push in
    let what = "\(printable(push.project)) › \(printable(push.what))"
    return .info("\(what) waits for \(duration(now - push.at)), until its remote has \(printable(push.commit, max: 13))")
  }
  lines += going.map { .job(pushedRow($0, router: pushed.router, now: now)) }
  lines += toComeLines(pushed.toCome.map { ($0.project, $0.name, $0.after) })
  lines += ended.map { .job(pushedRow($0, router: pushed.router, now: now)) }
  return lines.isEmpty ? [] : heading + lines
}

func pushedRow(_ job: LsView.Pushed.Job, router: String, now: Double) -> JobRow {
  let log: LogPlace?
  switch job.log {
  case .at(let address): log = logPlace(address).flatMap { if case .page = $0 { return $0 } else { return nil } }
  // Its id names a file here, and is the router's word: an id, or nothing.
  case .kept(let kept):
    log = kept && job.id.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber) } ? .router(id: job.id) : nil
  }
  let title = "\(printable(job.project)) › \(printable(job.name))"
  if let ended = job.endedAt {
    let ran = job.startedAt.map { ", ran \(duration(ended - $0))" } ?? ""
    let how = endedHow(job.state, exitCode: job.exitCode, replaced: job.replacedBy != nil)
    return JobRow(
      id: job.id, title: title, detail: "\(how) \(about(now - ended)) ago\(ran)", running: false, log: log, ended: true)
  }
  let running = job.state == "running"
  let since = running ? (job.startedAt ?? job.createdAt) : job.createdAt
  var detail = "\(running ? "running" : "waiting") for \(duration(now - since))"
  if running {
    // On the router's own machine, its name says where.
    detail += " on \(printable(job.machine ?? (job.target == "local" ? router : job.target ?? router)))"
    detail += timeLeft(ends: job.usualMs.map { since + $0 }, usual: job.usualMs, now: now)
  }
  let madeFor = [job.branch.map { printable($0, max: 40) }, job.pr.map { "#\($0.number)" }].compactMap { $0 }
  if !madeFor.isEmpty { detail += " · \(madeFor.joined(separator: " "))" }
  return JobRow(id: job.id, title: title, detail: detail, running: running, log: log)
}

/// What macOS says of a folder that its user didn't let a program open.
let notAllowed = "Operation not permitted"

/// Whether a folder waits for the user, in the system's settings or its question.
func isMacOSs(_ folder: LsView.Folder) -> Bool { folder.refused == nil || folder.refused == notAllowed }

/// A folder that doesn't open, by the projects in it, whose branches aren't watched meanwhile.
func closed(_ folder: LsView.Folder) -> String {
  let names = folder.projects.map { printable($0, max: 40) }.joined(separator: ", ")
  let theirs = folder.projects.count == 1 ? "its" : "their"
  switch folder.refused {
  case notAllowed: return "macOS doesn't let Towerline open \(names): \(theirs) branches aren't watched"
  case nil: return "macOS may be asking whether Towerline may open \(names): \(theirs) branches aren't watched"
  case .some(let why): return "Towerline can't open \(names) (\(printable(why))): \(theirs) branches aren't watched"
  }
}

/// Which machine a job that waits for another is for: the one that it names, or any of them.
func lineFor(_ job: LsView.Job) -> String {
  guard job.targets?.first == "machine" else { return "" }
  return " for \(job.onMachine.map { printable($0, max: 40) } ?? "another of your machines")"
}

func row(_ job: LsView.Job, now: Double) -> JobRow {
  let running = job.state == "running"
  let time = duration(now - job.since)
  let noSlot = job.weight == 0 && (job.target ?? job.targets?.first) == "local" ? ", takes no slot" : ""
  let detail =
    running
    ? "running for \(time)\((job.machine ?? job.target).map { " on \(printable($0))" } ?? "")\(estimate(job, now: now))\(noSlot)"
    : "waiting for \(time)\(estimate(job, now: now))\(noSlot)\(job.position.map { ", \(ordinal($0)) in line" } ?? "")\(lineFor(job))\(job.waitsFor.map(lockWait) ?? "")"
  let madeFor = [job.branch.map { printable($0, max: 40) }, job.pr.map { "#\($0.number)" }].compactMap { $0 }
  return JobRow(
    id: job.id, title: "\(printable(job.project)) › \(printable(job.name))",
    detail: madeFor.isEmpty ? detail : "\(detail) · \(madeFor.joined(separator: " "))", running: running,
    log: logPlace(job.log))
}

/// What a job's usual time says now, as the CLI says it: ", about 4 min left", ", starts in about 3 min", or nothing.
func estimate(_ job: LsView.Job, now: Double) -> String {
  if job.state == "running" { return timeLeft(ends: job.endsAt, usual: job.usualMs, now: now) }
  guard let starts = job.startsAt else { return "" }
  return starts > now ? ", starts in about \(about(starts - now))" : ", starts about now"
}

/// About how long a running job has left, against its usual time; nothing when it has none.
func timeLeft(ends: Double?, usual: Double?, now: Double) -> String {
  guard let ends, let usual else { return "" }
  return ends > now ? ", about \(about(ends - now)) left" : ", longer than usual (\(duration(usual)))"
}

/// How a job ended, in words.
func endedHow(_ state: String, exitCode: Int?, replaced: Bool) -> String {
  switch state {
  case "failed": return exitCode.map { "failed (exit \($0))" } ?? "failed"
  case "canceled": return replaced ? "replaced" : "canceled"
  default: return printable(state, max: 20)
  }
}

/// A target's name for a command that sends a job there: "Instabox", "Local or GitHub"; or a machine's, as its user wrote it.
func named(_ targets: [String]) -> String {
  let names = targets.map { target -> String in
    switch target {
    case "github": return "GitHub"
    case "machine": return "another of your machines"
    case "local", "instabox", "boat", "celesto": return target.prefix(1).uppercased() + target.dropFirst()
    default: return printable(target, max: 40)
    }
  }
  guard let last = names.last, names.count > 1 else { return names.first ?? "" }
  return "\(names.dropLast().joined(separator: ", ")) or \(last)"
}

/// A job that ended lately: how, how long ago, and how long it ran.
func endedRow(_ job: LsView.Recent, now: Double) -> JobRow {
  let how = endedHow(job.state, exitCode: job.exitCode, replaced: job.replacedBy != nil)
  let ran = job.ranMs.map { ", ran \(duration($0))" } ?? ""
  return JobRow(
    id: job.id, title: "\(printable(job.project)) › \(printable(job.name))",
    detail: "\(how) \(about(now - job.endedAt)) ago\(ran)", running: false, log: logPlace(job.log), ended: true,
    again: job.again.flatMap { $0.isEmpty ? nil : named($0) })
}

/// Whole seconds, none under 0. However large the number, which may be another machine's: `Int` stops the program at one
/// it can't hold.
func seconds(_ ms: Double) -> Int { Int((min(max(0, ms), 1e16) / 1000).rounded()) }

/// A while, in a few words, as the CLI says it: "40 s", "12 min", "5 h", "3 d".
func about(_ ms: Double) -> String {
  let s = seconds(ms)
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
  let s = seconds(ms)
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
  // As if it had been asked for 40 s, when it doesn't answer.
  for entry in entries(of: shown, now: now, unansweredSince: now - 40_000) {
    switch entry {
    case .info(let text): out.append("  \(text)")
    case .copy(let command): out.append("  Copy \(command) → the clipboard")
    case .settings: out.append("  \(settingsTitle) → \(foldersSettings)")
    case .standby(let row):
      out.append("  \(row.title)")
      out.append("      \(row.detail)")
      if row.lent { out.append("      \(takesBack) → towerline router take-back") }
      out.append("      \(row.pauses) → towerline router \(row.paused ? "resume" : "pause")")
      out.append("      \(standbyShown) → towerline dashboard machines --no-start")
    case .more(let count): out.append("  \(count) more on the dashboard → towerline dashboard --no-start")
    case .separator: out.append("  ---")
    case .dashboard: out.append("  Open dashboard → towerline dashboard --no-start")
    case .quit: out.append("  Quit Towerline's menu bar icon")
    case .job(let job):
      out.append("  \(job.title)")
      out.append("      \(job.detail)")
      switch job.log {
      case .file(let path): out.append("      Open its log → open -t \(path)")
      case .page(let url): out.append("      Open its log → \(url.absoluteString)")
      case .router(let id): out.append("      Open its log → towerline logs \(id)")
      case nil: out.append("      (no log)")
      }
      if let again = job.again { out.append("      Run again on \(again) → towerline rerun \(job.id)") }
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
