// towerline-menubar: the icon `towerline menu` puts in the macOS menu bar (docs/plan/interfaces.md › The menu bar). It
// only draws: what it shows is what `towerline ls --json` says, and what its items do is a towerline command.
//
//   towerline-menubar --folder DIR --version V [--replacing PID] -- TOWERLINE…
//                                                  the icon for Towerline's folder DIR, started by Towerline V,
//                                                  calling towerline as TOWERLINE…; in place of the icon PID, which
//                                                  it stops once it runs
//   towerline-menubar --describe NOW FILE…         the menus of the `ls --json` answers in the files, as text, at NOW
//   towerline-menubar --is-helper PID              whether a process is a menu bar helper, by its exit code
//   towerline-menubar --wait                       says `waiting`, and runs for a minute: a helper for the check to know
import AppKit

let arguments = Array(CommandLine.arguments.dropFirst())

if arguments.count >= 3, arguments[0] == "--describe", let now = Double(arguments[1]) {
  do {
    print(try describeFiles(Array(arguments.dropFirst(2)), now: now), terminator: "")
    exit(0)
  } catch {
    FileHandle.standardError.write(Data("towerline-menubar: \(error)\n".utf8))
    exit(1)
  }
}

if arguments.count == 2, arguments[0] == "--is-helper", let pid = Int32(arguments[1]) {
  exit(isMenuBarHelper(pid) ? 0 : 1)
}

if arguments == ["--wait"] {
  FileHandle.standardOutput.write(Data("waiting\n".utf8))
  sleep(60)
  exit(0)
}

var rest = arguments.count >= 4 ? Array(arguments.dropFirst(4)) : []
var replacing: Int32?
if rest.count >= 2, rest[0] == "--replacing", let pid = Int32(rest[1]), pid > 1 {
  replacing = pid
  rest = Array(rest.dropFirst(2))
}
guard arguments.count >= 4, arguments[0] == "--folder", arguments[2] == "--version", rest.count >= 2, rest[0] == "--"
else {
  FileHandle.standardError.write(
    Data(
      "usage: towerline-menubar --folder DIR --version V [--replacing PID] -- TOWERLINE… (towerline menu starts it)\n"
        .utf8))
  exit(2)
}

// No one at this Mac's screen (over SSH, before anyone signs in): there's no menu bar to draw in.
guard CGSessionCopyCurrentDictionary() != nil else { exit(0) }

let app = NSApplication.shared
// No Dock icon and no menu of its own: only the status item.
app.setActivationPolicy(.accessory)
let controller = Controller(
  towerline: Array(rest.dropFirst()), folder: arguments[1], version: arguments[3], replacing: replacing)
controller.start()
app.run()
