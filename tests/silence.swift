// Observe application activation and window ownership, never window contents.
import AppKit
import CoreGraphics

let workspace = NSWorkspace.shared
let stop = URL(fileURLWithPath: CommandLine.arguments[1])
let ready = URL(fileURLWithPath: CommandLine.arguments[2])
var sampleCount = 0
var dock = false
var focus = false
var hasWindow = false
var observed = Set<pid_t>()

func isShell(_ app: NSRunningApplication) -> Bool {
    app.executableURL?.lastPathComponent == "chrome-headless-shell"
}

let observer = workspace.notificationCenter.addObserver(
    forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main
) { notification in
    if let app = notification.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication,
       isShell(app) { focus = true }
}
FileManager.default.createFile(atPath: ready.path, contents: nil)
while !FileManager.default.fileExists(atPath: stop.path) {
    autoreleasepool {
        let apps = workspace.runningApplications.filter(isShell)
        guard !apps.isEmpty else { return }
        sampleCount += 1
        for app in apps {
            observed.insert(app.processIdentifier)
            if app.activationPolicy == .regular { dock = true }
            if app.isActive { focus = true }
        }
        guard let windows = CGWindowListCopyWindowInfo(
            [.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID
        ) as? [[String: Any]] else { exit(2) }
        if windows.contains(where: {
            observed.contains(($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? -1)
        }) { hasWindow = true }
    }
    RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.05))
}
print("samples=\(sampleCount), dock=\(dock), activated=\(focus), onScreenWindow=\(hasWindow)")
exit(sampleCount > 0 && !dock && !focus && !hasWindow ? 0 : 1)
