// towerline-menubar: the icon `towerline menu` puts in the macOS menu bar (docs/PLAN.md › The menu bar). It only
// draws: what it shows is what `towerline ls --json` says, and what its items do is a towerline command.
//
//   towerline-menubar --folder DIR --version V -- TOWERLINE…
//                                                  the icon for Towerline's folder DIR, started by Towerline V,
//                                                  calling towerline as TOWERLINE…
//   towerline-menubar --describe NOW FILE…         the menus of the `ls --json` answers in the files, as text, at NOW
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

guard arguments.count >= 6, arguments[0] == "--folder", arguments[2] == "--version", arguments[4] == "--" else {
  FileHandle.standardError.write(
    Data("usage: towerline-menubar --folder DIR --version V -- TOWERLINE… (towerline menu starts it)\n".utf8))
  exit(2)
}

// No one at this Mac's screen (over SSH, before anyone signs in): there's no menu bar to draw in.
guard CGSessionCopyCurrentDictionary() != nil else { exit(0) }

let app = NSApplication.shared
// No Dock icon and no menu of its own: only the status item.
app.setActivationPolicy(.accessory)
let controller = Controller(towerline: Array(arguments.dropFirst(5)), folder: arguments[1], version: arguments[3])
controller.start()
app.run()
